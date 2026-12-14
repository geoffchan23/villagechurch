/**
 * Village Church Newcastle: receipt reimbursement backend.
 *
 * Bound to the "Village Church Newcastle - Expenses" spreadsheet and deployed as a web app.
 * The /reimburse/ page on the website posts JSON here (as text/plain, so browsers skip the
 * CORS preflight). Each submission lands as a row in the Reimbursements tab, with its files in
 * a per-claim folder and an automatic receipt check from OpenAI.
 *
 * Settings live in Project Settings → Script properties:
 *   OPENAI_API_KEY   required for the receipt check (submissions still work without it)
 *   OPENAI_MODEL     optional, defaults to DEFAULT_MODEL below. If OpenAI retires the model,
 *                    calls fall back through FALLBACK_MODELS and the switch is logged.
 *   NOTIFY_EMAIL     optional fallback, comma-separated; the "Notify emails" row in the Settings
 *                    tab takes priority, so the treasurer can change who's emailed without the editor
 *   SUBMISSIONS_FOLDER_ID  written by setup()
 *
 * Errors (OpenAI failures, crashes) are written to the Errors tab and emailed to the notify list,
 * at most once every few hours per kind of error. Claims saved while the check was down are
 * re-checked by recheckUnchecked(), which setup() schedules to run every hour.
 *
 * Anyone can "log in" with their full name and email; there's no password. Each new email is added
 * to the Submitters tab (Name, Email, -, Active). Untick Active there to stop someone submitting.
 */

const SUBMITTERS = 'Submitters';
const CLAIMS = 'Reimbursements';
const CATEGORIES = 'Categories';
const ERRORS = 'Errors';
// gpt-5-mini was shut down on 2026-12-11; this is OpenAI's listed replacement.
const DEFAULT_MODEL = 'gpt-6.1-terra';
const FALLBACK_MODELS = ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-sol'];
const ERROR_EMAIL_HOURS = 6; // the same kind of error is emailed at most once in this window
const FINANCE_FOLDER_ID = '1xUnbkQEw_1ACkokCkgC9FemJZEvqU7TZ'; // "Village Church Finances" in Drive
const SESSION_HOURS = 6;
const MAX_BYTES = 30 * 1024 * 1024;

const CLAIM_HEADERS = [
  'Submitted', 'Claim ID', 'Name', 'Email', 'Purchase date', 'Store / payee', 'Category',
  'What it was for', 'Amount claimed (CAD)', 'Receipt currency', 'Receipts total (auto-read)',
  'Check', 'Issues found', "Submitter's explanation", 'Receipts', 'Notes from submitter',
  'Status', 'Reviewer notes', 'Cheque #', 'Receipt fingerprints',
];
const FINGERPRINT_COL = 20; // hidden; SHA-256 of each uploaded file, for duplicate checks
const HOURLY_LIMIT = 40;    // receipt reads + submissions per person per hour, to cap OpenAI spend
const STATUSES = ['Pending', 'Approved', 'Needs info', 'Rejected', 'Paid'];
// Only these stop a submission. Everything else (caps, personal items, store name, old dates,
// possible duplicates) is a warning: shown to the submitter, noted for the treasurer, never blocking.
const BLOCKING_TYPES = ['amount_mismatch', 'currency', 'not_a_receipt', 'unreadable'];
// Image types the OpenAI API reads; anything else is noted rather than checked.
const MODEL_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const SHEET_TYPES = [
  'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'application/vnd.oasis.opendocument.spreadsheet',
];

// ---------- One-time setup (run from the editor) ----------

function setup() {
  const ss = SpreadsheetApp.getActive();

  let subs = ss.getSheetByName(SUBMITTERS);
  if (!subs) {
    subs = ss.insertSheet(SUBMITTERS);
    subs.getRange(1, 1, 1, 5).setValues([['Name', 'Email', '(not used)', 'Active', 'Notes']]).setFontWeight('bold');
    subs.setFrozenRows(1);
    subs.getRange('D2:D200').insertCheckboxes();
    subs.setColumnWidth(2, 240);
    subs.setColumnWidth(5, 320);
  }

  let claims = ss.getSheetByName(CLAIMS);
  if (!claims) {
    claims = ss.insertSheet(CLAIMS);
    claims.getRange(1, 1, 1, CLAIM_HEADERS.length).setValues([CLAIM_HEADERS]).setFontWeight('bold');
    claims.setFrozenRows(1);
    claims.setFrozenColumns(1);
    const rows = claims.getMaxRows() - 1;
    claims.getRange(2, 17, rows, 1).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(STATUSES, true).build());
    claims.getRange(2, 9, rows, 1).setNumberFormat('$#,##0.00');
    claims.getRange(2, 1, rows, 1).setNumberFormat('yyyy-mm-dd hh:mm');
    claims.getRange(2, 13, rows, 2).setWrap(true);
    claims.setColumnWidth(13, 360);
    claims.setColumnWidth(14, 240);
    claims.hideColumns(FINGERPRINT_COL);
    const check = claims.getRange(2, 12, rows, 1);
    const status = claims.getRange(2, 17, rows, 1);
    claims.setConditionalFormatRules([
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('Not checked').setBackground('#cc0000')
        .setFontColor('#ffffff').setBold(true).setRanges([check]).build(),
      SpreadsheetApp.newConditionalFormatRule().whenFormulaSatisfied('=$L2="Not checked"').setBackground('#fce5cd')
        .setRanges([claims.getRange(2, 1, rows, CLAIM_HEADERS.length)]).build(),
      rule(check, 'OK', '#d9ead3'), rule(check, 'Check', '#fff2cc'), rule(check, 'Problem', '#f4cccc'),
      rule(status, 'Approved', '#d9ead3'), rule(status, 'Paid', '#cfe2f3'),
      rule(status, 'Needs info', '#fff2cc'), rule(status, 'Rejected', '#f4cccc'),
    ]);
  }

  errorSheet();

  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SUBMISSIONS_FOLDER_ID')) {
    const folder = DriveApp.getFolderById(FINANCE_FOLDER_ID).createFolder('Reimbursement Submissions');
    props.setProperty('SUBMISSIONS_FOLDER_ID', folder.getId());
  }

  // Re-check claims that were saved while the receipt check was down, every hour.
  if (!ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'recheckUnchecked')) {
    ScriptApp.newTrigger('recheckUnchecked').timeBased().everyHours(1).create();
  }
}

function rule(range, text, color) {
  return SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo(text).setBackground(color).setRanges([range]).build();
}

// ---------- Web app ----------

function doGet() {
  return json({ ok: true, service: 'Village Church reimbursements' });
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents);
    if (body.action === 'login') return json(login(body));
    const user = userForToken(body.token);
    if (!user) return json({ ok: false, error: 'session', message: 'Please log in again.' });
    if (body.action === 'me') return json({ ok: true, name: user.name, email: user.email, categories: categoryList() });
    if ((body.action === 'extract' || body.action === 'submit') && !withinLimit(user.email)) {
      return json({ ok: false, message: 'That’s a lot of receipts in a short time. Please wait an hour, or email the treasurer.' });
    }
    if (body.action === 'extract') return json(extract(user, body));
    if (body.action === 'submit') return json(submit(user, body));
    return json({ ok: false, message: 'Unknown action.' });
  } catch (err) {
    let action = '';
    try { action = JSON.parse(e.postData.contents).action || ''; } catch (_) { /* unreadable body */ }
    logError('web app' + (action ? ' (' + action + ')' : ''), err);
    return json({ ok: false, message: 'Something went wrong on our end. Please try again, or email the treasurer.' });
  }
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- Login ----------

function login(body) {
  const email = String(body.email || '').trim().toLowerCase();
  const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, field: 'email', message: 'Please enter a valid email address.' };
  if (!hasLastName(name)) return { ok: false, field: 'name', message: 'Please enter your first and last name.' };

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  let user;
  try {
    user = findSubmitter(email);
    const sheet = SpreadsheetApp.getActive().getSheetByName(SUBMITTERS);
    if (!user) {
      sheet.appendRow([name, email, '', true, 'Added on first login ' + Utilities.formatDate(new Date(), 'America/Toronto', 'yyyy-MM-dd')]);
      sheet.getRange(sheet.getLastRow(), 4).insertCheckboxes().check();
      user = findSubmitter(email);
    } else if (!hasLastName(user.name)) {
      // Older rows may only have a first name; fill in the full name they typed.
      sheet.getRange(user.row, 1).setValue(name);
      user.name = name;
    }
  } finally {
    lock.releaseLock();
  }
  if (!user.active) return { ok: false, message: 'This email can’t submit claims online. Please email the treasurer.' };

  const token = Utilities.getUuid();
  CacheService.getScriptCache().put('sess_' + token, email, SESSION_HOURS * 3600);
  return { ok: true, token, name: user.name, email, categories: categoryList() };
}

function hasLastName(name) {
  const words = String(name || '').trim().split(/\s+/);
  return words.length >= 2 && words[words.length - 1].replace(/[^\p{L}]/gu, '').length >= 2;
}

/** Counts reads and submissions per person, so an open form can't run up the OpenAI bill. */
function withinLimit(email) {
  const cache = CacheService.getScriptCache();
  const key = 'rate_' + email + '_' + Utilities.formatDate(new Date(), 'UTC', 'yyyyMMddHH');
  const n = Number(cache.get(key) || 0) + 1;
  cache.put(key, String(n), 3600);
  return n <= HOURLY_LIMIT;
}

function userForToken(token) {
  if (!token) return null;
  const email = CacheService.getScriptCache().get('sess_' + token);
  const user = email && findSubmitter(email);
  return user && user.active ? user : null; // removing someone from the sheet ends their session
}

function findSubmitter(email) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(SUBMITTERS);
  if (!sheet || !email) return null;
  const rows = sheet.getDataRange().getDisplayValues();
  const i = rows.findIndex((r, n) => n > 0 && String(r[1]).trim().toLowerCase() === email);
  if (i < 0) return null;
  return { name: String(rows[i][0]).trim(), email, row: i + 1, active: String(rows[i][3]).toUpperCase() === 'TRUE' };
}

function categoryList() {
  const sheet = SpreadsheetApp.getActive().getSheetByName(CATEGORIES);
  if (!sheet) return [];
  return sheet.getDataRange().getDisplayValues().slice(1)
    .filter(r => r[0] && !/^(Unsplit|Bank Fees|Sunday Rent)/.test(r[0]))
    .map(r => ({ name: r[0], description: r[2] || '' }))
    .concat([{ name: 'Other', description: 'Anything that doesn’t fit the categories above. Explain in “What it was for”.' }]);
}

// ---------- Submit ----------

/**
 * Runs the receipt check, then either returns the issues for the submitter to fix or explain
 * (nothing saved yet), or saves the claim. Check results are cached by a hash of the claim,
 * so "submit anyway" doesn't pay for a second model call.
 */
function submit(user, body) {
  const claim = cleanClaim(body.claim || {});
  const files = (body.files || []).filter(f => f && f.data);
  const missing = ['date', 'payee', 'category', 'purpose'].filter(k => !claim[k]);
  if (missing.length || !(claim.amount > 0)) return { ok: false, message: 'Please fill in every required field.' };
  // Allow a day of slack for time zones; the form already blocks future dates.
  const tomorrow = Utilities.formatDate(new Date(Date.now() + 864e5), 'America/Toronto', 'yyyy-MM-dd');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(claim.date) || claim.date > tomorrow) {
    return { ok: true, saved: false, check: { verdict: 'Problem', issues: [{ severity: 'problem', type: 'date', field: 'date', detail: 'The purchase date can’t be in the future.' }] } };
  }
  if (!files.length) return { ok: false, message: 'Please attach at least one receipt.' };
  const size = files.reduce((n, f) => n + f.data.length * 0.75, 0);
  if (size > MAX_BYTES) return { ok: false, message: 'Those files are too large together (30 MB max). Try fewer pages or smaller photos.' };

  const blobs = files.map(f => Utilities.newBlob(Utilities.base64Decode(f.data), f.type || 'application/octet-stream', f.name || 'receipt'));
  const hash = Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    JSON.stringify([user.email, claim, files.map(f => f.data)])));
  const cache = CacheService.getScriptCache();
  let check = JSON.parse(cache.get('chk_' + hash) || 'null');
  if (!check) {
    try {
      check = checkClaim(user, claim, blobs, fingerprints(files));
    } catch (err) {
      // Never let the receipt check stop a submission.
      logError('receipt check', err, user.email);
      check = failedCheck([], String(err && err.message || err));
    }
    if (!check.failed) cache.put('chk_' + hash, JSON.stringify(check), 3600);
  }

  settleVerdict(check);

  // Internal notes (check didn't run, a file type the model can't read) go to the treasurer only.
  const userIssues = check.issues.filter(i => !i.internal);
  const blocking = userIssues.filter(i => i.severity === 'problem');
  const explanation = String(body.explanation || '').trim();
  if (blocking.length && !body.confirm) return { ok: true, saved: false, check: { ...check, issues: userIssues } };
  if (blocking.length && !explanation) return { ok: false, message: 'Please add a short explanation before submitting anyway.' };

  const id = saveClaim(user, claim, blobs, check, explanation);
  return { ok: true, saved: true, id, warnings: userIssues.filter(i => i.severity !== 'problem') };
}

/** The server decides what blocks, whatever severity the model chose. */
function settleVerdict(check) {
  check.issues.forEach(i => { i.severity = !i.internal && i.severity === 'problem' && BLOCKING_TYPES.includes(i.type) ? 'problem' : 'check'; });
  if (!check.failed && check.verdict !== 'Not checked') {
    check.verdict = check.issues.some(i => i.severity === 'problem') ? 'Problem' : check.issues.length ? 'Check' : 'OK';
  }
  return check;
}

function cleanClaim(c) {
  const s = v => String(v || '').trim().slice(0, 1000);
  return {
    date: s(c.date), payee: s(c.payee), category: s(c.category), purpose: s(c.purpose),
    amount: Math.round(Number(c.amount) * 100) / 100, currency: s(c.currency) || 'CAD', notes: s(c.notes),
  };
}

function saveClaim(user, claim, blobs, check, explanation) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = SpreadsheetApp.getActive().getSheetByName(CLAIMS);
    // Next number after the highest existing ID, so deleted rows never cause a repeat.
    const ids = sheet.getLastRow() > 1 ? sheet.getRange(2, 2, sheet.getLastRow() - 1, 1).getValues().flat() : [];
    const next = ids.reduce((m, v) => Math.max(m, Number(String(v).replace(/\D/g, '')) || 0), 0) + 1;
    const id = 'R-' + String(next).padStart(4, '0');
    const root = DriveApp.getFolderById(PropertiesService.getScriptProperties().getProperty('SUBMISSIONS_FOLDER_ID'));
    const folder = root.createFolder(`${id} ${claim.date} ${user.name} $${claim.amount.toFixed(2)}`);
    blobs.forEach(b => folder.createFile(b));
    const link = `=HYPERLINK("${folder.getUrl()}","${blobs.length} file${blobs.length > 1 ? 's' : ''}")`;
    sheet.appendRow([
      new Date(), id, user.name, user.email, claim.date, claim.payee, claim.category, claim.purpose,
      claim.amount, claim.currency, check.receiptsTotal, check.verdict, formatIssues(check), explanation,
      link, claim.notes, 'Pending', '', '', blobs.map(fileHash).join(' '),
    ]);
    notify(id, user, claim, check);
    return id;
  } finally {
    lock.releaseLock();
  }
}

function formatIssues(check) {
  if (check.error) return check.error;
  if (!check.issues.length) return check.summary || '';
  return check.issues.map(i => '• ' + i.detail).join('\n');
}

function notify(id, user, claim, check, rechecked) {
  const to = notifyList();
  if (!to) return;
  const unchecked = check.verdict === 'Not checked';
  const warning = !unchecked ? '' :
    '⚠️ THE RECEIPT CHECK DID NOT RUN ON THIS CLAIM. Review the receipts by hand before approving.\n' +
    (check.failed ? `It failed with an error. If this keeps happening, the OpenAI key may have expired or run out of credit.\nError: ${check.failReason}\n` : 'No OpenAI key is set.\n') +
    '\n';
  const intro = rechecked ? 'The receipt check didn’t run when this claim was submitted. It has now been checked.\n\n' : '';
  MailApp.sendEmail(to, `${unchecked ? '⚠️ NOT CHECKED · ' : ''}${rechecked ? 'Re-checked · ' : ''}Reimbursement ${id}: ${user.name}, $${claim.amount.toFixed(2)} (${check.verdict})`,
    warning + intro +
    `${user.name} submitted $${claim.amount.toFixed(2)} for ${claim.purpose} (${claim.category}).\n\n` +
    `Check: ${check.verdict}\n${formatIssues(check)}\n\nReview it in the ${CLAIMS} tab:\n${SpreadsheetApp.getActive().getUrl()}`);
}

function notifyList() {
  return setting('Notify emails') || PropertiesService.getScriptProperties().getProperty('NOTIFY_EMAIL') || '';
}

/** Reads a value from the Settings tab (column A name, column B value). */
function setting(name) {
  const sheet = SpreadsheetApp.getActive().getSheetByName('Settings');
  if (!sheet) return '';
  const row = sheet.getDataRange().getDisplayValues().find(r => String(r[0]).trim().toLowerCase() === name.toLowerCase());
  return row ? String(row[1]).trim() : '';
}

/** A check result for when the model couldn't be reached; the claim still saves. */
function failedCheck(issues, reason) {
  issues.push({ severity: 'check', type: 'check_failed', internal: true,
    detail: 'The automatic receipt check didn’t run. Please review these receipts by hand.' });
  return { verdict: 'Not checked', issues, receiptsTotal: '', summary: '', failed: true, failReason: reason.slice(0, 500) };
}

// ---------- Receipt check ----------

function checkClaim(user, claim, blobs, prints, claimId) {
  const issues = duplicates(user, claim, prints, claimId).map(detail => ({ severity: 'check', type: 'duplicate', field: 'receipts', detail }));
  const key = PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY');
  if (!key) {
    return { verdict: issues.length ? 'Check' : 'Not checked', issues, receiptsTotal: '', summary: '',
      error: issues.length ? '' : 'Automatic check is off (no API key set).' };
  }

  const parts = receiptParts(blobs, name => issues.push({ severity: 'check', type: 'unreadable', internal: true,
    detail: `${name} couldn’t be checked automatically. Please review it by hand.` }));

  let result;
  try {
    result = callOpenAI(key, claim, parts);
  } catch (err) {
    logError('receipt check', err, user.email);
    return failedCheck(issues, String(err && err.message || err));
  }

  issues.push(...result.issues);
  const verdict = issues.some(i => i.severity === 'problem') ? 'Problem' : issues.length ? 'Check' : 'OK';
  const total = result.receipts_total == null ? '' : `${result.receipts_total.toFixed(2)} ${result.receipts_currency || ''}`.trim();
  return { verdict, issues, receiptsTotal: total, summary: result.summary, receipts: result.receipts };
}

/** Turns uploaded files into model input; calls skip(name) for files the model can't read. */
function receiptParts(blobs, skip) {
  const parts = [];
  blobs.forEach(b => {
    const type = b.getContentType();
    const name = b.getName();
    if (MODEL_IMAGE_TYPES.includes(type)) {
      parts.push({ type: 'input_text', text: `File: ${name}` });
      parts.push({ type: 'input_image', image_url: `data:${type};base64,${Utilities.base64Encode(b.getBytes())}`, detail: 'high' });
    } else if (type === 'application/pdf') {
      parts.push({ type: 'input_file', filename: name, file_data: `data:application/pdf;base64,${Utilities.base64Encode(b.getBytes())}` });
    } else if (SHEET_TYPES.includes(type) || /\.(csv|xlsx?|ods)$/i.test(name)) {
      parts.push({ type: 'input_text', text: `File: ${name} (spreadsheet contents)\n${spreadsheetText(b)}` });
    } else {
      skip(name);
    }
  });
  return parts;
}

// ---------- Read receipts to pre-fill the form ----------

const FORM_FIELDS = ['receipts', 'date', 'payee', 'category', 'purpose', 'amount', 'currency'];

/**
 * Reads the uploaded receipts and suggests values for the claim form. Never throws: if the model
 * is off or fails, the form simply opens empty for the submitter to fill in.
 */
function extract(user, body) {
  const files = (body.files || []).filter(f => f && f.data);
  if (!files.length) return { ok: false, message: 'Please add a receipt first.' };
  const size = files.reduce((n, f) => n + f.data.length * 0.75, 0);
  if (size > MAX_BYTES) return { ok: false, message: 'Those files are too large together (30 MB max). Try fewer pages or smaller photos.' };

  const prints = fingerprints(files);
  const fields = readFields(files, user);
  // Warn before they submit if this receipt, or one with the same date and total, is already in.
  const dupes = duplicates(user, fields || {}, prints);
  return { ok: true, fields, duplicates: dupes };
}

function readFields(files, user) {
  const key = PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY');
  if (!key) return null;

  const cache = CacheService.getScriptCache();
  const hash = 'ext_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    JSON.stringify(files.map(f => f.data))));
  const cached = cache.get(hash);
  if (cached) return JSON.parse(cached);

  try {
    const blobs = files.map(f => Utilities.newBlob(Utilities.base64Decode(f.data), f.type || 'application/octet-stream', f.name || 'receipt'));
    const skipped = [];
    const parts = receiptParts(blobs, name => skipped.push(name));
    if (!parts.length) return null;
    const fields = callExtract(key, parts);
    skipped.forEach(name => fields.uncertain.push({ field: 'receipts', detail: `We couldn’t read ${name}. Fill in its details by hand.` }));
    cache.put(hash, JSON.stringify(fields), 3600);
    return fields;
  } catch (err) {
    // The form still opens empty for the submitter to fill in, but the treasurer should know.
    logError('receipt read (form fill-in)', err, user.email);
    return null;
  }
}

function callExtract(key, parts) {
  const categories = categoryList();
  const prompt = [
    'You help volunteers at Village Church Newcastle (Ontario, Canada) claim church expenses. Read the attached receipts and fill in the claim form for them.',
    'Today is ' + Utilities.formatDate(new Date(), 'America/Toronto', 'yyyy-MM-dd') + '.',
    '',
    'Fields:',
    '- date: purchase date as YYYY-MM-DD. Card slips often print YY/MM/DD. If receipts have different dates, use the latest.',
    '- payee: the store or business name as people say it (e.g. "No Frills", not the franchise owner). Join different stores with " / ".',
    '- total: the grand total paid across all receipts, in the receipt currency.',
    '- currency: CAD, USD or Other.',
    '- category: exactly one of the names below, or null if none fits well.',
    '- purpose: a short description of what was bought, under 8 words (e.g. "Soup ingredients and brioche buns").',
    '',
    'Categories:',
    ...categories.map(c => `- ${c.name}${c.description ? ': ' + c.description : ''}`),
    '',
    'uncertain: list each field the submitter should look at, with one short sentence (under 20 words) written to them directly, e.g. "Add which event or ministry this was for." Never start with "You:". Include:',
    '- purpose, always: ask them to add which event or ministry it was for.',
    '- any field you could not read or had to guess, or a category you are unsure of.',
    '- amount, if the receipt is not in CAD: they must enter what their card was charged in Canadian dollars.',
    '- amount, if the total is over a cap in the chosen category note, or some items look personal (name them and their prices).',
    '- receipts, if a file is not a receipt or proof of payment, or is too blurry to read.',
    '- date, if it is in the future or more than 90 days ago.',
  ].join('\n');

  const schema = {
    type: 'object', additionalProperties: false,
    required: ['date', 'payee', 'total', 'currency', 'category', 'purpose', 'uncertain'],
    properties: {
      date: { type: ['string', 'null'] },
      payee: { type: ['string', 'null'] },
      total: { type: ['number', 'null'] },
      currency: { type: 'string', enum: ['CAD', 'USD', 'Other'] },
      category: { type: ['string', 'null'] },
      purpose: { type: ['string', 'null'] },
      uncertain: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['field', 'detail'],
        properties: { field: { type: 'string', enum: FORM_FIELDS }, detail: { type: 'string' } } } },
    },
  };
  const out = openAIJson(key, [{ type: 'input_text', text: prompt }, ...parts], 'receipt_fields', schema);
  if (out.category && !categories.some(c => c.name === out.category)) out.category = null;
  if (out.date && !/^\d{4}-\d{2}-\d{2}$/.test(out.date)) out.date = null;
  return out;
}

function fileHash(blob) {
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, blob.getBytes())).slice(0, 22);
}

function fingerprints(files) {
  return files.map(f => fileHash(Utilities.newBlob(Utilities.base64Decode(f.data))));
}

/**
 * Looks for earlier claims (from anyone, not rejected) that share a receipt file, or have the same
 * total on the same date. Returns one short sentence per match. skipId leaves out the claim
 * itself when re-checking one that's already saved.
 */
function duplicates(user, claim, prints, skipId) {
  const ss = SpreadsheetApp.getActive();
  const sheet = ss.getSheetByName(CLAIMS);
  if (!sheet || sheet.getLastRow() < 2) return [];
  const tz = String(ss.getSpreadsheetTimeZone() || 'Etc/GMT'); // dates in the sheet are midnight in this zone
  const day = v => v instanceof Date ? Utilities.formatDate(v, tz, 'yyyy-MM-dd') : String(v || '').slice(0, 10);
  const store = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const amount = claim.amount > 0 ? claim.amount : claim.currency === 'CAD' || !claim.currency ? claim.total : null;
  const payee = store(claim.payee);
  const width = Math.max(FINGERPRINT_COL, sheet.getLastColumn());
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, width).getValues();
  const found = [];
  rows.forEach(r => {
    if (!r[1] || r[16] === 'Rejected' || (skipId && r[1] === skipId)) return;
    const rowPrints = String(r[FINGERPRINT_COL - 1] || '').split(' ').filter(Boolean);
    const sameFile = (prints || []).some(p => rowPrints.includes(p));
    const sameAmount = amount > 0 && Math.abs(Number(r[8]) - amount) < 0.005;
    const rowStore = store(r[5]);
    const sameStore = payee && rowStore && (payee.includes(rowStore) || rowStore.includes(payee));
    const sameDay = claim.date && day(r[4]) === claim.date;
    // Same total on the same day; or, if we couldn't read a date, same total at the same store.
    if (!sameFile && !(sameAmount && (sameDay || (!claim.date && sameStore)))) return;
    const mine = String(r[3]).toLowerCase() === user.email;
    const when = Utilities.formatDate(r[0] instanceof Date ? r[0] : new Date(r[0]), 'America/Toronto', 'MMM d');
    const what = sameFile ? 'this receipt' : `a $${Number(r[8]).toFixed(2)} receipt from ${r[5]}`;
    found.push(`${mine ? 'You' : 'Someone'} already submitted ${what} on ${when} (claim ${r[1]}). Only submit it again if it’s a different purchase.`);
  });
  return found.slice(0, 3);
}

/** Converts a spreadsheet upload to CSV-ish text the model can read. */
function spreadsheetText(blob) {
  if (blob.getContentType() === 'text/csv' || /\.csv$/i.test(blob.getName())) return blob.getDataAsString().slice(0, 20000);
  const tmp = Drive.Files.create({ name: 'tmp ' + blob.getName(), mimeType: MimeType.GOOGLE_SHEETS }, blob);
  try {
    return SpreadsheetApp.openById(tmp.id).getSheets().map(s =>
      `# ${s.getName()}\n` + s.getDataRange().getDisplayValues().map(r => r.join(',')).join('\n')).join('\n\n').slice(0, 20000);
  } finally {
    DriveApp.getFileById(tmp.id).setTrashed(true);
  }
}

function callOpenAI(key, claim, parts) {
  const category = categoryList().find(c => c.name === claim.category);
  const prompt = [
    'You check church expense reimbursement claims for Village Church Newcastle, in Ontario, Canada.',
    'A volunteer bought things for the church and wants to be paid back. Compare what they typed with the attached receipts and report anything the treasurer should look at.',
    'Reimbursements are paid in Canadian dollars. Ontario HST is 13%; groceries are mostly tax-free.',
    '',
    'The claim as entered:',
    `- Purchase date: ${claim.date}`,
    `- Store / payee: ${claim.payee}`,
    `- Category: ${claim.category}${category ? ' (' + category.description + ')' : ''}`,
    `- What it was for: ${claim.purpose}`,
    `- Amount claimed: $${claim.amount.toFixed(2)} CAD`,
    `- Currency on receipts (per submitter): ${claim.currency}`,
    `- Notes: ${claim.notes || '(none)'}`,
    '',
    'Look for these, and only report real problems:',
    '- amount_mismatch: the amount claimed is more than the receipts total. Claiming less is fine when personal items were left out, but say so if the gap is not explained.',
    '- currency: a receipt is in USD or another currency but the claim looks like the foreign amount was entered as CAD, or the submitter marked CAD for a foreign receipt. A converted amount within about 10% of the expected exchange rate is fine.',
    '- personal_items: items unlikely to be church purchases for this purpose (personal care, alcohol, clothing, household items, items for one family). Name the items and amounts. Hand-drawn stars, ticks or crossings-out on a receipt usually mark which lines are claimed; respect them.',
    '- date: the receipt date is far from the date entered, or more than 90 days old.',
    '- not_a_receipt: an order confirmation, cart, or bank screenshot rather than a proof of payment, or a file that is not a receipt at all.',
    '- unreadable: a receipt that is too faded, cropped or blurry to read the total.',
    '- payee: the store on the receipts doesn’t match the store entered.',
    '- policy: anything in the category note above that the claim breaks (for example a cap).',
    'Use severity "problem" only for a clear error: claiming more than the receipts total, a currency mix-up, a file that is not a receipt, or an unreadable total. Use "check" for everything else, including category caps, personal items, store name differences and old dates.',
    'Set field to the one form field the submitter should look at: receipts (the files themselves), date, payee, category, purpose, amount or currency.',
    'Write each detail as one short sentence (under 20 words) shown right under that field. Speak to the submitter as "you", with no greeting or name. Include amounts where they help, e.g. "The receipt total is $84.20 but you entered $111.00."',
    'Report each problem once, on the field that best fixes it.',
    'If everything matches, return an empty issues list.',
  ].join('\n');

  const schema = {
    type: 'object', additionalProperties: false,
    required: ['receipts', 'receipts_total', 'receipts_currency', 'issues', 'summary'],
    properties: {
      receipts: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['file', 'store', 'date', 'currency', 'total'],
        properties: { file: { type: 'string' }, store: { type: 'string' }, date: { type: 'string' },
          currency: { type: 'string' }, total: { type: ['number', 'null'] } } } },
      receipts_total: { type: ['number', 'null'] },
      receipts_currency: { type: 'string' },
      issues: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['severity', 'type', 'field', 'detail'],
        properties: { severity: { type: 'string', enum: ['problem', 'check'] },
          field: { type: 'string', enum: ['receipts', 'date', 'payee', 'category', 'purpose', 'amount', 'currency'] },
          type: { type: 'string', enum: ['amount_mismatch', 'currency', 'personal_items', 'date', 'not_a_receipt', 'unreadable', 'payee', 'policy', 'other'] },
          detail: { type: 'string' } } } },
      summary: { type: 'string' },
    },
  };

  return openAIJson(key, [{ type: 'input_text', text: prompt }, ...parts], 'receipt_check', schema);
}

/**
 * Calls the OpenAI Responses API with structured output and returns the parsed JSON. If the model
 * has been retired or isn't available, tries FALLBACK_MODELS in turn and logs the switch, so a
 * deprecation slows nothing down while someone updates OPENAI_MODEL.
 */
function openAIJson(key, content, name, schema) {
  const props = PropertiesService.getScriptProperties();
  const chosen = props.getProperty('OPENAI_MODEL') || DEFAULT_MODEL;
  const cache = CacheService.getScriptCache();
  // After a fallback works, use it straight away for a while instead of retrying the dead model.
  const known = cache.get('model_for_' + chosen);
  const models = [...new Set([known || chosen, chosen, ...FALLBACK_MODELS])];
  let lastErr;
  for (const model of models) {
    try {
      const out = openAIRequest(key, model, content, name, schema);
      if (model !== chosen && model !== known) {
        cache.put('model_for_' + chosen, model, ERROR_EMAIL_HOURS * 3600);
        logError('OpenAI model', new Error(`The model "${chosen}" isn't available, so "${model}" was used instead. ` +
          `Set OPENAI_MODEL to "${model}" in Script properties (or remove it to use the default).`));
      }
      return out;
    } catch (err) {
      lastErr = err;
      if (!err.modelGone) throw err; // key, credit or input problems won't be fixed by another model
    }
  }
  throw lastErr;
}

function openAIRequest(key, model, content, name, schema) {
  const payload = {
    model,
    input: [{ role: 'user', content }],
    text: { format: { type: 'json_schema', name, strict: true, schema } },
  };
  // Reasoning models: keep it quick. If a model rejects the setting, retry once without it.
  let reasoning = /^(gpt-[5-9]|o\d)/.test(model);
  for (;;) {
    if (reasoning) payload.reasoning = { effort: 'low' }; else delete payload.reasoning;
    const res = UrlFetchApp.fetch('https://api.openai.com/v1/responses', {
      method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + key },
      payload: JSON.stringify(payload), muteHttpExceptions: true,
    });
    const code = res.getResponseCode();
    const body = res.getContentText();
    if (code === 200) {
      const out = JSON.parse(body);
      const text = (out.output || []).flatMap(o => o.content || []).find(c => c.type === 'output_text');
      if (!text) throw new Error(`OpenAI (${model}) returned no text: ` + body.slice(0, 500));
      return JSON.parse(text.text);
    }
    let error = {};
    try { error = JSON.parse(body).error || {}; } catch (_) { /* not JSON */ }
    if (reasoning && code === 400 && (String(error.param || '').startsWith('reasoning') || /reasoning/i.test(error.message || ''))) {
      reasoning = false;
      continue;
    }
    const err = new Error(`OpenAI ${code} (${model}): ${body.slice(0, 500)}`);
    err.modelGone = error.code === 'model_not_found' || (code === 404 && /deprecat|does not exist|not found/i.test(error.message || ''));
    throw err;
  }
}

/** Run from the editor after setting OPENAI_API_KEY to confirm the key and model work. */
function testOpenAI() {
  const key = PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY');
  const r = callOpenAI(key, { date: '2026-10-01', payee: 'Test', category: 'Other', purpose: 'Test', amount: 1, currency: 'CAD', notes: '' },
    [{ type: 'input_text', text: 'No receipts attached; this is a connection test.' }]);
  console.log(JSON.stringify(r, null, 2));
}

// ---------- Error log ----------

function errorSheet() {
  const ss = SpreadsheetApp.getActive();
  let sheet = ss.getSheetByName(ERRORS);
  if (!sheet) {
    sheet = ss.insertSheet(ERRORS);
    sheet.getRange(1, 1, 1, 5).setValues([['Time', 'Where', 'Submitter', 'Error', 'Notes']]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.getRange('A2:A').setNumberFormat('yyyy-mm-dd hh:mm');
    sheet.getRange('D2:D').setWrap(true);
    sheet.setColumnWidth(2, 200);
    sheet.setColumnWidth(3, 220);
    sheet.setColumnWidth(4, 520);
  }
  return sheet;
}

/**
 * Records an error in the Errors tab and emails the notify list, at most once per
 * ERROR_EMAIL_HOURS for the same kind of error so a long outage doesn't flood inboxes.
 * Never throws: logging must not break the thing that failed.
 */
function logError(where, err, who) {
  const message = String(err && err.message || err);
  console.error(where + ': ' + (err && err.stack || message));
  try {
    errorSheet().appendRow([new Date(), where, who || '', message.slice(0, 5000), '']);
  } catch (e) {
    console.error('Could not write to the Errors tab: ' + e);
  }
  try {
    const to = notifyList();
    if (!to) return;
    // Same place + same message (ignoring numbers like IDs and times) counts as the same error.
    const kind = Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5,
      where + '|' + message.replace(/\d+/g, '#').slice(0, 300)));
    const cache = CacheService.getScriptCache();
    if (cache.get('errmail_' + kind)) return;
    cache.put('errmail_' + kind, '1', ERROR_EMAIL_HOURS * 3600);
    MailApp.sendEmail(to, `⚠️ Reimbursements error: ${where}`,
      `The reimbursement system hit an error.\n\nWhere: ${where}\n${who ? `Submitter: ${who}\n` : ''}Error: ${message.slice(0, 2000)}\n\n` +
      `Claims still save when this happens, and any claim saved without its receipt check is re-checked ` +
      `automatically every hour once the problem is fixed.\n\n` +
      `You won’t get another email about this same error for ${ERROR_EMAIL_HOURS} hours. Every occurrence is listed in the ` +
      `${ERRORS} tab:\n${SpreadsheetApp.getActive().getUrl()}`);
  } catch (e) {
    console.error('Could not email the error: ' + e);
  }
}

// ---------- Re-check claims saved while the check was down ----------

/**
 * Runs the receipt check on Pending claims marked "Not checked" (saved while OpenAI was failing),
 * updates their row, and emails the result. setup() runs this every hour; you can also run it
 * from the editor. Stops early if the check is still failing, and before Apps Script's time limit.
 */
function recheckUnchecked() {
  const key = PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY');
  if (!key) return console.log('No OPENAI_API_KEY set; nothing to re-check.');
  const cache = CacheService.getScriptCache();
  if (cache.get('recheck_running')) return console.log('A re-check is already running.');
  cache.put('recheck_running', '1', 600);

  const started = Date.now();
  let done = 0;
  try {
    const ss = SpreadsheetApp.getActive();
    const sheet = ss.getSheetByName(CLAIMS);
    if (!sheet || sheet.getLastRow() < 2) return;
    const tz = String(ss.getSpreadsheetTimeZone() || 'America/Toronto');
    const width = Math.max(FINGERPRINT_COL, sheet.getLastColumn());
    const range = sheet.getRange(2, 1, sheet.getLastRow() - 1, width);
    const rows = range.getValues();
    const formulas = range.getFormulas();
    const todo = rows.map((r, i) => ({ r, link: formulas[i][14] }))
      .filter(({ r }) => r[1] && r[11] === 'Not checked' && (r[16] === 'Pending' || !r[16]));

    for (const { r, link } of todo) {
      if (Date.now() - started > 4.5 * 60 * 1000) break; // leave room under the 6-minute limit
      const id = r[1];
      try {
        const folderId = (String(link).match(/folders\/([\w-]+)/) || [])[1];
        if (!folderId) throw new Error('Couldn’t find the receipts folder link in the Receipts column.');
        const blobs = [];
        const files = DriveApp.getFolderById(folderId).getFiles();
        while (files.hasNext()) blobs.push(files.next().getBlob());
        if (!blobs.length) throw new Error('The receipts folder is empty.');

        const user = { name: String(r[2]), email: String(r[3]).trim().toLowerCase() };
        const claim = {
          date: r[4] instanceof Date ? Utilities.formatDate(r[4], tz, 'yyyy-MM-dd') : String(r[4]).slice(0, 10),
          payee: String(r[5]), category: String(r[6]), purpose: String(r[7]),
          amount: Number(r[8]), currency: String(r[9] || 'CAD'), notes: String(r[15] || ''),
        };
        const prints = String(r[FINGERPRINT_COL - 1] || '').split(' ').filter(Boolean);
        const check = settleVerdict(checkClaim(user, claim, blobs, prints, id));
        if (check.failed) {
          console.log(`Re-check of ${id} failed again (logged in ${ERRORS}); trying again next hour.`);
          break; // OpenAI is still failing; no point hammering it
        }

        // Find the row again by ID in case rows moved while we were checking.
        const ids = sheet.getRange(2, 2, sheet.getLastRow() - 1, 1).getValues().flat();
        const row = ids.indexOf(id) + 2;
        if (row < 2) continue;
        sheet.getRange(row, 11, 1, 3).setValues([[check.receiptsTotal, check.verdict, formatIssues(check)]]);
        notify(id, user, claim, check, true);
        done++;
      } catch (err) {
        logError(`re-check ${id}`, err, String(r[3]));
      }
    }
    console.log(`Re-checked ${done} of ${todo.length} unchecked claim(s).`);
  } finally {
    cache.remove('recheck_running');
  }
}

