/**
 * Receipt sorter for Gmail (Google Apps Script)
 * ------------------------------------------------
 * Scores incoming emails for how much they look like a receipt, order
 * confirmation, bill or refund, and labels them in Gmail:
 *
 *   Receipts/Purchase                 orders and receipts with amounts
 *   Receipts/Bill                     invoices, bills, direct debit notices, subscriptions
 *   Receipts/Refund or cancellation   refunds, cancellations, declined payments
 *   Receipts/Delivery                 dispatch / delivery / collection updates
 *   Receipts/Maybe                    borderline: worth a look while tuning
 *
 * Purchase, Bill and Refund also get the parent "Receipts" label, so
 * label:receipts finds everything with money in it.
 *
 * Every email it considers is written to a log spreadsheet ("Receipt
 * sorter log" in your Drive) with its score and the reasons, so the rules
 * can be tuned. It lives in the LOG_FOLDER set in CONFIG.
 *
 * SAVING RECEIPTS TO DRIVE: in the same pass, each email labelled Purchase,
 * Bill, Refund or Delivery is saved to RECEIPTS_FOLDER (your shared tracker
 * folder) as a PDF (one PDF per email, not per thread), together with
 * any PDF attached to it, in a subfolder per account and year:
 *   <your email>/2025/2025-03-14 Purchase - Example Shop - Your order ... [msgid].pdf
 * Every saved email is listed on a "Saved to Drive" tab in the log spreadsheet,
 * which is also how the script knows not to save anything twice.
 *
 * FUNCTIONS TO RUN (pick from the dropdown in the Apps Script editor):
 *   previewLast90Days  Scores the last 90 days and writes the log, WITHOUT labelling.
 *                      Run this first.
 *   setup              Creates the labels and an hourly trigger that labels new mail
 *                      and saves new receipts to Drive.
 *   backfill           Labels older mail and saves its receipts, back to BACKFILL_FROM,
 *                      in one pass. Continues itself automatically until finished,
 *                      even if a run is cut off. Keeps within a daily share of run
 *                      time, and waits a few hours whenever Gmail's daily limit is
 *                      reached.
 *   showProgress       Says how far back the backfill has got and how many receipts
 *                      this account has saved. Safe to run at any time.
 *   restartBackfill    Runs the backfill again from today, to fill any gaps.
 *   testSaveReceipts   Labels and saves the 5 most recent receipts so you can check them.
 *   removeAllLabels    Undo: removes this script's labels from every email.
 *
 * Nothing is sent, forwarded, deleted or archived. The script only adds labels,
 * writes the log spreadsheet and creates PDF files in the Receipts folder.
 */

const CONFIG = {
  LABELS: {
    Parent: 'Receipts',
    Purchase: 'Receipts/Purchase',
    Bill: 'Receipts/Bill',
    Refund: 'Receipts/Refund or cancellation',
    Delivery: 'Receipts/Delivery',
    Maybe: 'Receipts/Maybe',
  },

  // Score needed to label. Below LABEL_THRESHOLD but at or above
  // MAYBE_THRESHOLD goes to Receipts/Maybe (or Delivery for delivery updates).
  LABEL_THRESHOLD: 5,
  MAYBE_THRESHOLD: 3,

  // How far back backfill() goes (YYYY/MM/DD).
  BACKFILL_FROM: '2025/01/01',

  LOG_SPREADSHEET_NAME: 'Receipt sorter log',

  // Where the log spreadsheet lives (your shared tracker folder).
  // If you change this later, the existing log is moved on the next run.
  LOG_FOLDER: 'PASTE_FOLDER_LINK_HERE',

  // The shared Drive folder where receipts are saved as PDFs, in a subfolder per
  // account and year. Set to '' to stop saving to Drive.
  RECEIPTS_FOLDER: 'PASTE_FOLDER_LINK_HERE',

  // Which labels get saved to Drive. Delivery is included because dispatch
  // emails show which items went in which parcel.
  SAVE_TYPES: ['Purchase', 'Bill', 'Refund', 'Delivery'],

  // Consumer Google accounts get 90 minutes of triggered run time a day in
  // total. backfill() keeps to this many, leaving room for the hourly run.
  BACKFILL_MINUTES_PER_DAY: 60,

  // Consumer Google accounts also have a daily limit on Gmail calls, counted over
  // a rolling 24 hours. When backfill() reaches it, it waits this many hours and
  // tries again (the hourly run just picks up its mail a little later).
  GMAIL_LIMIT_RETRY_HOURS: 3,

  MAX_BODY_CHARS: 20000,
  OVERLAP_MINUTES: 90, // hourly runs re-check a little overlap so nothing slips through

  // Senders that are almost always transactional. Matched as a substring of
  // the sender address, so 'example-shop.com' matches orders@example-shop.com.
  KNOWN_SENDERS: [
    // Payment services and marketplaces used almost everywhere.
    'paypal.com', 'stripe.com', 'squareup.com', 'sumup.com', 'shopifyemail.com',
    'googleplay-noreply@google.com', 'payments-noreply@google.com', 'apple.com',
    'amazon.', 'ebay.', 'etsy.com', 'uber.com', 'airbnb', 'booking.com', 'eventbrite',
    // ADD YOUR OWN below: your supermarkets, energy and phone providers, takeaway
    // and travel apps, and any small business that emails you receipts. For example:
    // 'example-supermarket.com', 'example-energy.com',
  ],

  // Senders that are never receipts, whatever they say.
  IGNORE_SENDERS: [
    'googlewallet-noreply@google.com',
    // Add senders whose marketing emails keep getting labelled by mistake.
  ],

  // Gmail searches that find candidates. Each is combined with a date window
  // and the exclusions below. The first is Gmail's own Purchases category.
  CANDIDATE_QUERIES: [
    'category:purchases',
    'subject:(receipt OR invoice OR order OR ordered OR booking OR confirmation OR confirmed OR payment ' +
      'OR paid OR tickets OR ticket OR refund OR refunded OR cancelled OR canceled OR subscription ' +
      'OR renewal OR renew OR statement OR trip OR "direct debit" OR purchase OR bill OR "you sent" OR "you paid")',
    '(subtotal OR "order total" OR "amount paid" OR "total paid" OR "order number" OR "transaction id" ' +
      'OR "booking reference" OR "vat receipt")',
    '("receipt attached" OR "receipt is attached" OR "find the receipt" OR "find your receipt" OR "invoice attached" ' +
      'OR "find your invoice" OR "invoice is attached")',
  ],
  EXCLUDE_QUERY: '-in:sent -in:chats -in:spam -in:trash -in:drafts',
};

/* ------------------------------------------------------------------ */
/* Entry points                                                         */
/* ------------------------------------------------------------------ */

/** Scores the last 90 days and writes the log. Applies no labels and saves nothing. */
function previewLast90Days() {
  // A week at a time, newest first, writing the log as it goes. Stops early
  // (with what it has logged so far) rather than hitting the 6-minute limit.
  const began = Date.now();
  const DAY = 24 * 3600 * 1000;
  const stopAt = began - 90 * DAY;
  let cursor = began;
  let scored = 0;
  while (cursor > stopAt) {
    if (Date.now() - began > 4 * 60 * 1000) {
      Logger.log('Preview stopped early at %s to stay within the time limit; that is plenty to review.', new Date(cursor));
      break;
    }
    const windowStart = Math.max(cursor - 7 * DAY, stopAt);
    scored += processWindow_(new Date(windowStart), new Date(cursor), { dryRun: true, runName: 'preview' }).scored;
    cursor = windowStart;
  }
  Logger.log('Preview done: %s emails scored. Log: %s', scored, getLogSpreadsheet_().getUrl());
}

/** Creates the labels and the hourly trigger. Safe to run more than once. */
function setup() {
  Object.values(CONFIG.LABELS).forEach(getOrCreateLabel_);
  deleteTriggersFor_('labelNewMail');
  ScriptApp.newTrigger('labelNewMail').timeBased().everyHours(1).create();
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('lastRun')) props.setProperty('lastRun', String(Date.now()));
  getLogSpreadsheet_();
  if (!receiptsFolderId_()) Logger.log('WARNING: RECEIPTS_FOLDER is not set in CONFIG, so receipts will be labelled but not saved to Drive.');
  Logger.log('Set up. New mail will be labelled (and receipts saved) every hour. Log: %s', getLogSpreadsheet_().getUrl());
}

/** Runs hourly: labels mail that arrived since the last run and saves new receipts to Drive. */
function labelNewMail() {
  const props = PropertiesService.getScriptProperties();
  const now = Date.now();
  const last = Number(props.getProperty('lastRun')) || now - 24 * 3600 * 1000;
  const start = new Date(last - CONFIG.OVERLAP_MINUTES * 60 * 1000);
  let ctx = null;
  if (receiptsFolderId_()) {
    ctx = saveContext_({ maxMs: 4 * 60 * 1000 });
    if (!ctx) return; // the backfill is running; this hour's mail is picked up next hour
  }
  try {
    const r = processWindow_(start, new Date(now), { dryRun: false, runName: 'hourly', ctx, outOfTime: ctx && ctx.outOfTime });
    if (r.complete) props.setProperty('lastRun', String(now)); // otherwise the next run carries on from here
  } catch (e) {
    if (!isGmailLimit_(e)) throw e;
    Logger.log("Gmail's daily limit was reached; new mail will be handled on a later run.");
  } finally {
    if (ctx) finishSave_(ctx);
  }
}

/**
 * Labels older mail and saves its receipts to Drive, two weeks at a time from
 * now back to BACKFILL_FROM, in one pass. Carries on by itself until finished,
 * even if a run is cut off, and keeps within a daily share of Gmail's allowance
 * and of the run time Google allows, so hourly labelling keeps working.
 */
function backfill() {
  const props = PropertiesService.getScriptProperties();
  const stopAt = parseDate_(CONFIG.BACKFILL_FROM).getTime();
  let cursor = Number(props.getProperty('backfillCursor')) || Date.now();
  const STEP = 14 * 24 * 3600 * 1000;

  // Schedule the next run before starting, so that even if Google stops this
  // run at its 6-minute limit, the backfill still carries on.
  props.setProperty('backfillCursor', String(cursor));
  deleteTriggersFor_('backfill');
  ScriptApp.newTrigger('backfill').timeBased().after(8 * 60 * 1000).create();

  // Daily share of triggered run time (90 minutes a day on personal accounts).
  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  if (props.getProperty('backfillDay') !== today) {
    props.setProperty('backfillDay', today);
    props.setProperty('backfillMs', '0');
  }
  const usedMs = Number(props.getProperty('backfillMs')) || 0;
  const allowMs = CONFIG.BACKFILL_MINUTES_PER_DAY * 60 * 1000;
  if (usedMs >= allowMs) return pauseBackfill_('backfill', 3, `Reached ${reachedDate_(cursor)}. Today's share of run time is used up.`);

  const began = Date.now();
  const maxMs = Math.min(4 * 60 * 1000, allowMs - usedMs);
  const outOfTime = () => Date.now() - began > maxMs;
  let ctx = null;
  if (receiptsFolderId_()) {
    ctx = saveContext_({ began, maxMs });
    if (!ctx) return; // the hourly run is busy; the run scheduled above tries again
  }
  let hitLimit = false;
  try {
    while (cursor > stopAt) {
      const windowStart = Math.max(cursor - STEP, stopAt);
      const r = processWindow_(new Date(windowStart), new Date(cursor),
        { dryRun: false, runName: 'backfill', outOfTime, ctx,
          // Keep progress thread by thread, so hitting Gmail's limit loses nothing.
          onProgress: at => { if (at < cursor) { cursor = at; props.setProperty('backfillCursor', String(cursor)); } } });
      if (!r.complete) break;
      cursor = windowStart;
      props.setProperty('backfillCursor', String(cursor));
      if (outOfTime()) break;
    }
  } catch (e) {
    if (!isGmailLimit_(e)) throw e;
    hitLimit = true;
  } finally {
    if (ctx) finishSave_(ctx);
    props.setProperty('backfillMs', String(usedMs + (Date.now() - began)));
  }
  const saved = ctx ? ` (${ctx.count} receipts saved this run)` : '';
  if (hitLimit) {
    return pauseBackfill_('backfill', CONFIG.GMAIL_LIMIT_RETRY_HOURS,
      `Reached ${reachedDate_(cursor)}. Gmail's daily limit was reached${saved}.`);
  }
  if (cursor <= stopAt) {
    deleteTriggersFor_('backfill');
    props.deleteProperty('backfillCursor');
    props.setProperty('backfillDone', 'yes');
    Logger.log('Backfill complete back to %s%s.', CONFIG.BACKFILL_FROM, saved);
    return;
  }
  deleteTriggersFor_('backfill');
  ScriptApp.newTrigger('backfill').timeBased().after(60 * 1000).create();
  Logger.log('Reached %s%s; continuing automatically in a minute.', reachedDate_(cursor), saved);
}

function reachedDate_(ms) {
  return Utilities.formatDate(new Date(ms), Session.getScriptTimeZone(), 'd MMM yyyy');
}

/** Says how far back the backfill has got and how many receipts this account has saved. */
function showProgress() {
  const props = PropertiesService.getScriptProperties();
  const me = myAddress_();
  const cursor = Number(props.getProperty('backfillCursor'));
  let status;
  if (props.getProperty('backfillDone') === 'yes' && !cursor) status = `Backfill complete back to ${CONFIG.BACKFILL_FROM}.`;
  else if (cursor) status = `Backfill has reached ${reachedDate_(cursor)} (going back to ${CONFIG.BACKFILL_FROM}).`;
  else status = 'Backfill has not been started.';
  const next = ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'backfill').length ? ' It is scheduled to carry on by itself.' : '';
  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const mins = props.getProperty('backfillDay') === today ? Math.round((Number(props.getProperty('backfillMs')) || 0) / 60000) : 0;

  const sheet = savedSheet_();
  const last = sheet.getLastRow();
  let count = 0, oldest = null, newest = null;
  const byYear = {};
  if (last > 1) {
    sheet.getRange(2, 1, last - 1, 10).getValues().forEach(r => {
      if (String(r[2]).toLowerCase() !== me || /^incomplete/.test(String(r[9]))) return;
      count++;
      const d = r[1] instanceof Date ? r[1] : new Date(r[1]);
      if (isNaN(d)) return;
      if (!oldest || d < oldest) oldest = d;
      if (!newest || d > newest) newest = d;
      const y = d.getFullYear();
      byYear[y] = (byYear[y] || 0) + 1;
    });
  }
  const years = Object.keys(byYear).sort().map(y => `${y}: ${byYear[y]}`).join(', ');
  Logger.log(`${status}${next} Run time used today: ${mins} of ${CONFIG.BACKFILL_MINUTES_PER_DAY} minutes.`);
  Logger.log(`${me}: ${count} receipts saved` +
    (oldest ? `, emails from ${reachedDate_(oldest.getTime())} to ${reachedDate_(newest.getTime())}` : '') +
    (years ? ` (${years})` : '') + '.');
}

/**
 * Starts the backfill again from today, back to BACKFILL_FROM. Emails already
 * saved are skipped quickly, so this mainly picks up anything a cut-off run missed.
 */
function restartBackfill() {
  PropertiesService.getScriptProperties().deleteProperty('backfillCursor');
  deleteTriggersFor_('backfill');
  backfill();
}

/** Saves the 5 most recent receipts from the last 30 days (labelling them too), so you can check the PDFs. */
function testSaveReceipts() {
  if (!requireReceiptsFolder_()) return;
  const now = Date.now();
  const ctx = saveContext_({ limit: 5 });
  if (!ctx) return;
  try {
    processWindow_(new Date(now - 30 * 24 * 3600 * 1000), new Date(now), { dryRun: false, runName: 'test', ctx, outOfTime: ctx.outOfTime });
  } finally {
    finishSave_(ctx);
  }
  Logger.log('Saved %s emails (%s PDF attachments). Look in: %s', ctx.count, ctx.attachments, ctx.accountFolder.getUrl());
}

/** Undo: removes all of this script's labels from every email (labels themselves are kept). */
function removeAllLabels() {
  Object.values(CONFIG.LABELS).forEach(name => {
    const label = GmailApp.getUserLabelByName(name);
    if (!label) return;
    let threads;
    do {
      threads = label.getThreads(0, 100);
      if (threads.length) label.removeFromThreads(threads);
    } while (threads.length === 100);
  });
  Logger.log('Removed receipt labels from all emails.');
}

/* ------------------------------------------------------------------ */
/* Core: one pass that scores, labels and saves                         */
/* ------------------------------------------------------------------ */

/**
 * Scores candidate emails between start and end, labels their threads and,
 * when opts.ctx is given, saves qualifying emails to Drive. Returns
 * { scored, complete }; complete is false if it stopped early (time, Gmail
 * share or the test limit), in which case the caller runs this window again.
 */
function processWindow_(start, end, opts) {
  const window = ` after:${Math.floor(start.getTime() / 1000)} before:${Math.floor(end.getTime() / 1000)}`;
  const me = myAddress_();
  const cache = CacheService.getScriptCache();
  const ctx = opts.dryRun ? null : (opts.ctx || null);

  // Collect candidate threads from all queries, remembering which came from Purchases.
  const threads = {};
  CONFIG.CANDIDATE_QUERIES.forEach((q, i) => {
    searchAll_(`${q} ${CONFIG.EXCLUDE_QUERY}${window}`).forEach(t => {
      const id = t.getId();
      if (!threads[id]) threads[id] = { thread: t, inPurchases: false };
      if (i === 0) threads[id].inPurchases = true;
    });
  });

  // Threads Gmail files under Promotions count against being a receipt.
  const promotions = new Set(searchAll_(`category:promotions ${CONFIG.EXCLUDE_QUERY}${window}`).map(t => t.getId()));

  // Newest first, so that if this run stops part-way, the next one can carry on
  // from the last thread it finished rather than starting the window again.
  const ordered = Object.values(threads);
  ordered.forEach(t => { countGmail_(1); t.last = t.thread.getLastMessageDate().getTime(); });
  ordered.sort((a, b) => b.last - a.last);
  let resumeAt = end.getTime();

  const rows = [];
  const ourLabels = new Set(Object.values(CONFIG.LABELS));
  const labelObjs = {};
  const toCache = []; // marked as done only once labelled and saved
  let scored = 0;
  let complete = true;

  try {
    let slowest = 0;
    for (let i = 0; i < ordered.length; i++) {
      const { thread, inPurchases } = ordered[i];
      if (opts.outOfTime && opts.outOfTime()) { complete = false; break; }
      // Don't start a thread that probably can't be finished in the time left.
      if (ctx && slowest && ctx.msLeft() < slowest * 1.5) { complete = false; break; }
      const threadStart = Date.now();
      if (ctx && ctx.limit && ctx.count >= ctx.limit) { complete = false; break; }
      countGmail_(2);
      const alreadyLabelled = thread.getLabels().some(l => ourLabels.has(l.getName()));
      // A labelled thread only needs another look if its receipts may not be saved yet.
      if (alreadyLabelled && !opts.dryRun && !ctx) continue;

      const decisions = new Set();
      const toSave = [];
      thread.getMessages().forEach(msg => {
        // Cheapest checks first: emails already handled are skipped without reading them.
        const id = msg.getId();
        if (!opts.dryRun && cache.get(id)) return;
        if (ctx && ctx.saved.has(id)) return;
        const date = msg.getDate();
        if (date < start || date > end) return;
        if (isFromMe_(msg, me)) return; // skip my own messages in the thread
        countGmail_(3);
        const email = {
          from: msg.getFrom().toLowerCase(),
          subject: msg.getSubject() || '',
          body: (msg.getPlainBody() || '').slice(0, CONFIG.MAX_BODY_CHARS),
          inPurchases,
          inPromotions: promotions.has(thread.getId()),
        };
        const r = scoreEmail(email);
        const decision = decide(r);
        scored++;
        if (decision) decisions.add(decision);
        const needsSaving = ctx && CONFIG.SAVE_TYPES.indexOf(decision) !== -1;
        if (needsSaving) toSave.push({ msg, type: decision });
        if (!opts.dryRun && !needsSaving) toCache.push(id); // saved ones are tracked in the record instead
        if (!alreadyLabelled || opts.dryRun) {
          rows.push([
            new Date(), opts.runName + (opts.dryRun ? ' (no labels applied)' : ''), date, msg.getFrom(),
            email.subject, r.score, decision || '(none)', r.type || '', r.signals.join('; '),
            `https://mail.google.com/mail/?authuser=${encodeURIComponent(me)}#all/${thread.getId()}`,
          ]);
        }
      });

      if (!opts.dryRun && !alreadyLabelled) {
        decisions.forEach(d => labelsFor_(d).forEach(name => {
          countGmail_(1);
          (labelObjs[name] = labelObjs[name] || getOrCreateLabel_(name)).addToThread(thread);
        }));
      }
      for (const p of toSave) {
        if (ctx.hardOutOfTime()) { complete = false; break; }
        saveMessage_(p.msg, p.type, '', ctx);
        if (ctx.limit && ctx.count >= ctx.limit) { complete = false; break; }
      }
      if (!complete) break;
      // Every thread still to do has no email later than the next thread's latest,
      // so a later run can start just after that instead of at the window's end.
      const next = ordered[i + 1];
      resumeAt = Math.min(resumeAt, next ? Math.floor(next.last / 1000) * 1000 + 1000 : start.getTime());
      if (opts.onProgress) opts.onProgress(resumeAt);
      slowest = Math.max(slowest, Date.now() - threadStart);
    }
  } finally {
    appendLog_(rows);
  }
  toCache.forEach(id => cache.put(id, '1', 21600));
  return { scored, complete, resumeAt };
}

/* ------------------------------------------------------------------ */
/* Saving receipts to Drive                                             */
/* ------------------------------------------------------------------ */

function saveMessage_(msg, type, note, ctx) {
  countGmail_(4); // body, recipients, attachments
  const date = msg.getDate();
  const folder = yearFolder_(ctx, date);
  const base = fileBase_(date, type, msg.getFrom(), msg.getSubject(), msg.getId(), ctx.tz);
  // Record the email before saving it. If Google stops the run part-way through,
  // the email is not retried endlessly; its row just keeps the "incomplete" note.
  const retry = ctx.incomplete[msg.getId()];
  const attempt = retry ? retry.attempts + 1 : 1;
  const row = [new Date(), date, ctx.me, msg.getFrom(), msg.getSubject() || '', type, msg.getId(), '', 0,
    `incomplete: the run stopped while saving this email (attempt ${attempt})`];
  const r = retry ? retry.row : ctx.sheet.getLastRow() + 1;
  delete ctx.incomplete[msg.getId()];
  ctx.sheet.getRange(r, 1, 1, row.length).setValues([row]);
  ctx.saved.add(msg.getId());

  // On a retry, reuse whatever the interrupted run already saved.
  const existing = {};
  if (retry) {
    const it = folder.searchFiles(`title contains '[${msg.getId()}]'`);
    while (it.hasNext()) { const f = it.next(); existing[f.getName()] = f; }
  }
  let pdf = existing[base + '.pdf'] || existing[base + '.html'];
  if (pdf) {
    // already saved by the interrupted run
  } else try {
    pdf = folder.createFile(htmlToPdf_(emailHtml_(msg, ctx), base));
  } catch (e) {
    try {
      pdf = folder.createFile(htmlToPdf_(plainHtml_(msg, ctx), base));
      note = (note ? note + '; ' : '') + 'layout could not be converted, saved as plain text';
    } catch (e2) {
      // Never let one awkward email stop the run: keep it as an HTML file instead.
      pdf = folder.createFile(Utilities.newBlob(emailHtml_(msg, ctx), 'text/html', base + '.html'));
      note = (note ? note + '; ' : '') + 'could not be converted to PDF, saved as HTML';
    }
  }
  let attached = 0;
  const atts = msg.getAttachments({ includeInlineImages: false, includeAttachments: true }) || [];
  atts.forEach(a => {
    if (!/pdf/i.test(a.getContentType() || '') && !/\.pdf$/i.test(a.getName() || '')) return;
    const name = `${base} - attachment - ${cleanName_(a.getName() || 'file.pdf', 80)}`;
    const fileName = /\.pdf$/i.test(name) ? name : name + '.pdf';
    if (!existing[fileName]) folder.createFile(a.copyBlob().setName(fileName));
    attached++;
  });
  ctx.count++;
  ctx.attachments += attached;
  row[7] = pdf.getUrl();
  row[8] = attached;
  row[9] = note + (attempt > 1 ? `${note ? '; ' : ''}saved on attempt ${attempt}` : '');
  ctx.sheet.getRange(r, 1, 1, row.length).setValues([row]);
}

/** Sets up one saving run: folders, the record of saved emails, a lock and a clock. */
function saveContext_(opts) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    Logger.log('Another save is running; skipping this one.');
    return null;
  }
  const me = myAddress_();
  const root = DriveApp.getFolderById(receiptsFolderId_());
  const accountFolder = subfolder_(root, me || 'account');
  const sheet = savedSheet_();
  // Emails already saved, plus a note of any a previous run was stopped part-way through
  // (retried up to 3 times, then left for a person to look at).
  const saved = new Set();
  const incomplete = {};
  const last = sheet.getLastRow();
  if (last > 1) {
    sheet.getRange(2, 7, last - 1, 4).getValues().forEach((r, i) => {
      const id = String(r[0] || '');
      if (!id) return;
      const m = String(r[3] || '').match(/^incomplete.*?attempt (\d+)/);
      if (m && Number(m[1]) < 3) incomplete[id] = { row: i + 2, attempts: Number(m[1]) };
      else saved.add(id);
    });
  }
  const began = opts.began || Date.now();
  const maxMs = opts.maxMs || 4.5 * 60 * 1000;
  return {
    me, tz: Session.getScriptTimeZone(), accountFolder, years: {}, saved, incomplete, sheet, lock,
    count: 0, attachments: 0, limit: opts.limit || 0,
    outOfTime: () => Date.now() - began > maxMs,
    // Saves already under way for a thread may run a little past maxMs, well
    // inside Google's 6-minute limit, so a slow thread can still be finished.
    hardOutOfTime: () => Date.now() - began > maxMs + 60 * 1000,
    msLeft: () => maxMs + 60 * 1000 - (Date.now() - began),
  };
}

function finishSave_(ctx) {
  ctx.lock.releaseLock();
}

function savedSheet_() {
  const ss = getLogSpreadsheet_();
  let sheet = ss.getSheetByName('Saved to Drive');
  if (!sheet) {
    sheet = ss.insertSheet('Saved to Drive');
    sheet.appendRow(['Saved', 'Email date', 'Account', 'From', 'Subject', 'Type', 'Message ID', 'PDF', 'PDF attachments', 'Note']);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function receiptsFolderId_() {
  return folderIdFrom_(CONFIG.RECEIPTS_FOLDER);
}

function requireReceiptsFolder_() {
  if (receiptsFolderId_()) return true;
  Logger.log('Set RECEIPTS_FOLDER in CONFIG to the Drive Receipts folder link first.');
  return false;
}

function myAddress_() {
  return (Session.getActiveUser().getEmail() || Session.getEffectiveUser().getEmail() || '').toLowerCase();
}

function isFromMe_(msg, me) {
  return !!me && msg.getFrom().toLowerCase().indexOf(me) !== -1;
}

function subfolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function yearFolder_(ctx, date) {
  const y = String(date.getFullYear());
  if (!ctx.years[y]) ctx.years[y] = subfolder_(ctx.accountFolder, y);
  return ctx.years[y];
}

/** "2025-03-14 Purchase - Example Shop - Your order [18f3a...]" */
function fileBase_(date, type, from, subject, id, tz) {
  const day = Utilities.formatDate(date, tz, 'yyyy-MM-dd');
  return `${day} ${type} - ${cleanName_(senderName_(from), 40)} - ${cleanName_(subject || '(no subject)', 90)} [${id}]`;
}

function senderName_(from) {
  const m = String(from || '').match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>/);
  if (m && m[1].trim()) return m[1].trim();
  const addr = m ? m[2] : String(from || '');
  const at = addr.indexOf('@');
  return at === -1 ? addr : addr.slice(at + 1);
}

function cleanName_(s, max) {
  const t = String(s).replace(/[\\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1).trim() + '…' : t;
}

function escapeHtml_(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function headerHtml_(msg, ctx) {
  const rows = [
    ['From', msg.getFrom()], ['To', msg.getTo()], ['Date', Utilities.formatDate(msg.getDate(), ctx.tz, 'd MMM yyyy HH:mm')],
    ['Subject', msg.getSubject()], ['Saved from', ctx.me], ['Gmail message ID', msg.getId()],
  ];
  return '<table style="font:12px Arial,sans-serif;border-bottom:1px solid #999;margin-bottom:12px;padding-bottom:6px">' +
    rows.map(r => `<tr><td style="padding-right:12px"><b>${r[0]}</b></td><td>${escapeHtml_(r[1])}</td></tr>`).join('') +
    '</table>';
}

/** The email's own HTML, with a header block of who/when/what on top. */
function emailHtml_(msg, ctx) {
  const raw = msg.getBody() || '';
  const styles = (raw.match(/<style[\s\S]*?<\/style>/gi) || []).join('\n');
  const bodyMatch = raw.match(/<body[^>]*>([\s\S]*)<\/body>/i);
  const body = (bodyMatch ? bodyMatch[1] : raw).replace(/<script[\s\S]*?<\/script>/gi, '');
  return `<html><head><meta charset="utf-8">${styles}</head><body>${headerHtml_(msg, ctx)}${body}</body></html>`;
}

/** Fallback when the HTML won't convert: the plain-text version of the email. */
function plainHtml_(msg, ctx) {
  return `<html><head><meta charset="utf-8"></head><body>${headerHtml_(msg, ctx)}` +
    `<pre style="font:12px monospace;white-space:pre-wrap">${escapeHtml_(msg.getPlainBody() || '')}</pre></body></html>`;
}

function htmlToPdf_(html, base) {
  return Utilities.newBlob(html, 'text/html', base + '.html').getAs('application/pdf').setName(base + '.pdf');
}

/* ------------------------------------------------------------------ */
/* Scoring: pure functions, no Google services (tested offline)        */
/* ------------------------------------------------------------------ */

const MONEY_RE = /£\s?\d[\d,]*(?:\.\d{2})?|\b\d[\d,]*\.\d{2}\s?(?:gbp|eur|usd)\b|\b(?:gbp|eur|usd)\s?\d[\d,]*(?:\.\d{2})?|[$€]\s?\d[\d,]*(?:\.\d{2})?/gi;

const KEYWORD_AMOUNT_RE = /\b(total|paid|amount|price|cost|charged|fare)\b[^0-9\n£$€]{0,15}\d[\d,]*\.\d{2}\b/gi;

function countAmounts(text) {
  const m = text.match(MONEY_RE) || [];
  const k = m.length ? [] : (text.match(KEYWORD_AMOUNT_RE) || []);
  return m.length + k.length;
}

function matchesAny(from, list) {
  return list.some(s => from.indexOf(s.toLowerCase()) !== -1);
}

/*
 * Subject patterns. Strong ones are near-certain money emails; medium ones
 * usually are. Tuned against several hundred hand-checked emails.
 */
const STRONG_SUBJECT_RE = new RegExp([
  'receipt', 'invoice', '^ordered:',
  'order (confirmation|summary)', 'order\\b.{0,25}\\b(is )?confirm(ed|ation)', '🧾', 'confirmation of (your )?order',
  'thanks? (you )?for (your|shopping)[a-z .\'’-]{0,20}(order|purchase|booking)?',
  'payment (has been |was )?(received|confirmation|confirmed|receipt|successful|taken|processed)', 'proof of payment',
  'payment of .{1,60} (was|has been) (successful|received|confirmed|completed?)',
  'your ([\\w.]+ )?purchase (from|of|with|confirm|receipt)', 'purchase (was )?(successful|complete)',
  'donation', 'gift (confirmation|receipt)', 'thank(s| you) for your (gift|donation)',
  'your ([\\w.]+ ){0,3}bill is (ready|available|attached)', 'your new bill',
  'you (paid|sent a payment|made a payment)', "you've paid", 'charge confirmation',
  'refund(ed)? (for|of|issued)', 'your refund', 'has been refunded',
  'trip with uber', 'we got your changes', "you've made changes to your .*order", 'amended your order',
  'order & pay', 'purchase confirmed', 'purchase confirmation',
].join('|'));
const MEDIUM_SUBJECT_RE = new RegExp([
  'your ([\\w.]+ )?order', 'order (no|number|ref|#)', 'booking confirm', 'your booking',
  'parking (receipt|summary|session)', 'charging session', 'energy statement', '\\bbill\\b',
  "we'll (take|collect) a", 'direct debit', 'subscription (will )?renew', 'renewal (notice|reminder|confirmation)',
  'membership (charge|renewal|confirmation)', '(insurance|policy|membership|subscription|plan|cover) (will )?renew',
].join('|'));
const DELIVERY_SUBJECT_RE = /dispatched|despatched|shipped|has been sent|out for delivery|delivered|on its way|on the way|ready (for|to) collect|ready for collection|collect(ed)? your|has been collected|pick up your order|your (\w+ )*parcel|expecting your|we've got your .*parcel|tracking|arriving|delivery (update|estimate|notification|slot|date|time)|scheduled for delivery|rescheduled/;
const COURIER_SENDERS = ['dpd.co.uk', 'ups.com', 'evri.com', 'hermes', 'royalmail', 'parcelforce', 'yodel', 'dhl.', 'fedex', 'inpost', 'shipping.amazon', 'shipment-tracking@', 'despatches'];
const TRANSACTIONAL_SENDER_RE = /(^|[@.+_-])(billing|mybill|bills?|invoices?|receipts?|payments?|orders?|order-update|auto-confirm|confirmation|bookings?|accounts?)[@.+]/;
const REF_BODY_RE = /order (number|no\.?|#|id|ref)|booking (reference|ref)|transaction (id|ref)|invoice (number|no\.?|#|id)|receipt (number|no\.?|#)|order reference|payment reference|account no/;

/**
 * email: { from, subject, body, inPurchases, inPromotions }
 * returns { score, type, content, signals[] }
 *   content = true when the email itself (not just its sender) looks transactional.
 */
function scoreEmail(email) {
  const from = (email.from || '').toLowerCase();
  const s = (email.subject || '').toLowerCase().replace(/[‘’]/g, "'");
  const b = (email.body || '').toLowerCase().replace(/[‘’]/g, "'");
  const isReply = /^(re|fw|fwd):/.test(s);
  let score = 0;
  let content = false;
  const signals = [];
  const add = (n, why) => { score += n; signals.push((n > 0 ? '+' : '') + n + ' ' + why); };

  if (matchesAny(from, CONFIG.IGNORE_SENDERS)) {
    return { score: -99, type: null, content: false, signals: ['ignored sender'] };
  }

  // --- Positive signals
  const known = matchesAny(from, CONFIG.KNOWN_SENDERS);
  const courier = matchesAny(from, COURIER_SENDERS);
  if (known) add(2, 'known sender');
  if (courier) add(2, 'courier');
  if (email.inPurchases) add(2, 'Gmail Purchases category');
  if (!known && !courier && TRANSACTIONAL_SENDER_RE.test(from.replace(/^.*</, ''))) add(2, 'transactional sender address');

  const discountSubject = /[£$€]\s?\d[\d,.]*\s*(off|discount|voucher|credit)|(save|win|worth|up to|earn|get) (up to )?[£$€]\s?\d|% off/.test(s);
  const subjAmount = countAmounts(email.subject) > 0 && !discountSubject;
  const amounts = countAmounts(email.subject + '\n' + email.body);
  if (subjAmount) { add(3, 'amount in subject'); content = true; }
  else if (amounts >= 1) { add(2, 'money amount'); content = true; }
  if (amounts >= 3) add(1, 'several amounts');

  // "Order dispatched (Receipt #123)": the receipt number is only a reference on a delivery update.
  const sCore = DELIVERY_SUBJECT_RE.test(s) ? s.replace(/\(?\breceipt\s*#\s*[\w-]+\)?/g, ' ') : s;
  const strong = STRONG_SUBJECT_RE.test(sCore);
  const medium = !strong && MEDIUM_SUBJECT_RE.test(sCore);
  const refundish = /refund|cancel+ed|cancellation|payment (declined|failed|unsuccessful)|could not be processed/.test(s);
  const deliveryish = DELIVERY_SUBJECT_RE.test(s);
  if (strong) { add(5, 'receipt-like subject'); content = true; }
  else if (medium) { add(3, 'order/bill-like subject'); content = true; }
  else if (refundish) { add(3, 'refund/cancellation subject'); content = true; }
  if (deliveryish && !strong) { add(2, 'delivery update subject'); content = true; }

  if (/(#\s?[a-z0-9-]{4,}|\b\d{6,}\b|\b[a-z]{2,4}[-_]?\d{5,}\b)/.test(s)) add(1, 'reference in subject');
  const hasRef = REF_BODY_RE.test(b);
  if (hasRef) { add(1, 'reference number'); content = true; }
  if (amounts && /\b(sub-?total|total paid|amount paid|order total|grand total|total)\b/.test(b)) add(1, 'total');
  if (/\b(qty|quantity)\b/.test(b)) add(1, 'quantities');
  if (/\bvat\b/.test(b)) add(1, 'VAT');
  if (/thank(s| you) for (your ([\w.]+ ){0,3})?(order|purchase|shopping|paying)|you've (placed|authorised|paid)|we('ve| have) (received|got) your (order|payment)|your order (has been|was) (placed|received)|processing your order|amount charged|purchase (was )?(successful|complete)/.test(b.slice(0, 400))) {
    add(2, 'purchase wording in body'); content = true;
  }
  if (/(please )?find (attached )?(the |your )?(receipt|invoice)s?( is)? attached|(receipt|invoice) (is )?attached|attached (is )?(your|the) (receipt|invoice)/.test(b.slice(0, 400))) {
    add(3, 'receipt/invoice attached'); content = true;
  }

  // --- Negative signals
  if (discountSubject || /your next order|promo code|discount code|% off|\bsale\b|offer ends|\bdeals?\b|recommended for you|you might like|new arrivals|newsletter|shop now|don't miss|last chance to (buy|save)|last order dates|on sale|win tickets|\bwin\b|free trial|gift card/.test(s)) {
    add(-3, 'marketing subject');
  }
  if (/password|security alert|sign-?in attempt|new (device|sign-?in|login)|verify your|verification (code|settings)|purchase verification|one-time (code|passcode)|activation confirmation|face id|fingerprint/.test(s)) {
    add(-6, 'account/security email');
  }
  if (/submitted an offer|outbid|\bbid\b|watchlist|price drop|back in stock|left in your (basket|cart)|still thinking|promotional (credit|code)|clubcard|\bpoints\b|\brewards?\b|voucher/.test(s)) {
    add(-4, 'not a purchase (offer/points/basket)');
  }
  if (/payout report|updates? to our|terms (and|&) conditions|user agreement|privacy policy|finish setting up|recall|warranty/.test(s)) {
    add(-5, 'not spending');
  }
  if (/review your|rate your|how did we do|tell us what you think|\bfeedback\b|how was your|love to know what you think|love your feedback/.test(s)) {
    add(-4, 'review request');
  } else if (/share your experience|take (a|our) (short |quick )?survey|leave (us )?a review|rate your (order|purchase|experience)/.test(b.slice(0, 300))) {
    add(-4, 'survey/review request');
  }
  // Bank/investment statements are account notices, not receipts (energy statements are bills).
  if (/statement/.test(s) && !/energy statement/.test(s) && !subjAmount) {
    add(-4, 'account statement notice');
  }
  // A booking, reservation or appointment with no money in it is not spending.
  if (/booking|reservation|appointment|registration/.test(s) && !amounts && !/receipt|invoice|payment/.test(s)) {
    add(-3, 'booking with no amount');
  }
  if (/\bfree (order|registration|ticket|event)|free plan|you're on the free/.test(s + ' ' + b.slice(0, 300))) {
    add(-4, 'free, no money');
  }
  if (/action required|jump back in|keep your subscription|will be (cancell?ed|deactivated) (soon|in )|being deactivated|if you do not/.test(s + ' ' + b.slice(0, 200))) {
    add(-4, 'warning, not a transaction');
  }
  if (/receipt of (your |the )?(\w+ )?(application|request|enquiry|documents?|submission|claim|form)|application (received|receipt)/.test(s)) {
    add(-4, 'application acknowledgement');
  }
  if (/order has (been )?(completely |partially )?(filled|started to fill)|fill price|limit price|share (dealing|purchase|sale)|trade (executed|confirmation)|investment account|\bisa\b|portfolio/.test(s + ' ' + b.slice(0, 300))) {
    add(-5, 'investment/trading, not spending');
  }
  if (/\bquot(e|ation)\b/.test(s)) add(-3, 'a quote, not a purchase');
  if (/interest payment|dividend|you've received (a|an|your) (payment|interest|dividend|refund of interest)|payout/.test(s)) {
    add(-3, 'money coming in, not spending');
  }
  if (refundish && !/order|subscription|plan|membership|booking|payment|purchase|ticket|refund|return/.test(s)) {
    add(-3, 'cancellation not about an order');
  }
  if (isReply && !known) add(-2, 'reply in a conversation');
  if (email.inPromotions) {
    if (strong || (medium && amounts)) add(-1, 'Gmail Promotions (but receipt-like)');
    else add(-3, 'Gmail Promotions category');
  }
  if (!hasRef && !strong && /unsubscribe|manage (your )?(email )?preferences/.test(b)) add(-2, 'marketing footer, no reference');

  return { score, type: classify(s, b, isReply), content, signals };
}

function classify(s, b, isReply) {
  const head = s + ' ' + b.slice(0, 600);
  const bodyHead = b.slice(0, 300);
  if (/refund|cancel+ed|cancellation|payment (declined|failed|unsuccessful)|declined|could not be processed|unable to take payment|return(ed)? (received|processed)|credit note/.test(s)) {
    return 'Refund';
  }
  if ((isReply || /your order|order (no|number)/.test(s)) && /refunded|cancelled and refunded|unable to take payment|payment (was )?declined/.test(bodyHead)) {
    return 'Refund';
  }
  if (/unable to take payment|payment (failed|declined|unsuccessful)/.test(bodyHead)) return 'Refund';
  const sCore = DELIVERY_SUBJECT_RE.test(s) ? s.replace(/\(?\breceipt\s*#\s*[\w-]+\)?/g, ' ') : s;
  if (DELIVERY_SUBJECT_RE.test(sCore) && !STRONG_SUBJECT_RE.test(sCore)) {
    // A "delivered" email that carries the final charge (e.g. grocery apps) is the receipt.
    return /(final )?amount charged|total charged/.test(bodyHead) ? 'Purchase' : 'Delivery';
  }
  if (/^your order|order from|update on your order/.test(s) && /may be delayed|has been (dispatched|despatched|shipped|sent)|is on its way|was dispatched today|ready (and waiting|for collection)/.test(bodyHead)) {
    return 'Delivery';
  }
  if (/invoice|\bbill\b|statement|direct debit|we'll (take|collect)|payment (due|reminder)|renewal|renews?\b|subscription|membership/.test(head)) {
    return 'Bill';
  }
  return 'Purchase';
}

/** Turns a score + type into one decision name (or null for no label). */
function decide(r) {
  // Without anything receipt-like in the email itself, a trusted sender alone isn't enough.
  if (r.score >= CONFIG.LABEL_THRESHOLD && r.content) return r.type;
  // Delivery updates and refunds/cancellations are useful context and low-risk, so a lower bar applies.
  if ((r.type === 'Delivery' || r.type === 'Refund') && r.score >= CONFIG.MAYBE_THRESHOLD && r.content) return r.type;
  if (r.score >= CONFIG.MAYBE_THRESHOLD) return 'Maybe';
  return null;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                              */
/* ------------------------------------------------------------------ */

function labelsFor_(decision) {
  const names = [CONFIG.LABELS[decision]];
  if (decision === 'Purchase' || decision === 'Bill' || decision === 'Refund') names.push(CONFIG.LABELS.Parent);
  return names;
}

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

/* Rough count of Gmail calls (kept for testing). */
let gmailCalls_ = 0;
function countGmail_(n) { gmailCalls_ += n; }

function isGmailLimit_(e) {
  return /too many times|Service invoked|rate limit|quota/i.test(String(e && e.message || e));
}

/** Stops a backfill for a while and schedules it to try again. */
function pauseBackfill_(fn, hours, why) {
  deleteTriggersFor_(fn);
  ScriptApp.newTrigger(fn).timeBased().after(hours * 3600 * 1000).create();
  Logger.log('%s: %s Trying again in %s hours.', fn, why, hours);
}

function searchAll_(query) {
  const out = [];
  let start = 0;
  let batch;
  do {
    countGmail_(1);
    batch = GmailApp.search(query, start, 100);
    out.push.apply(out, batch);
    start += batch.length;
  } while (batch.length === 100 && start < 2000);
  return out;
}

function getLogSpreadsheet_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('logSpreadsheetId');
  if (id) {
    try {
      const existing = SpreadsheetApp.openById(id);
      placeLog_(existing.getId(), props);
      return existing;
    } catch (e) { /* deleted: recreate below */ }
  }
  const ss = SpreadsheetApp.create(CONFIG.LOG_SPREADSHEET_NAME);
  const sheet = ss.getSheets()[0];
  sheet.setName('Log');
  sheet.appendRow(['Processed', 'Run', 'Email date', 'From', 'Subject', 'Score', 'Decision', 'Type', 'Why', 'Link']);
  sheet.setFrozenRows(1);
  props.setProperty('logSpreadsheetId', ss.getId());
  props.deleteProperty('logFolderPlaced');
  placeLog_(ss.getId(), props);
  return ss;
}

// Moves the log into CONFIG.LOG_FOLDER. Only acts when the setting has changed
// since the last move, so it costs nothing on normal hourly runs.
function placeLog_(fileId, props) {
  const folderId = folderIdFrom_(CONFIG.LOG_FOLDER);
  if (!folderId || props.getProperty('logFolderPlaced') === folderId) return;
  try {
    DriveApp.getFileById(fileId).moveTo(DriveApp.getFolderById(folderId));
    props.setProperty('logFolderPlaced', folderId);
  } catch (e) {
    Logger.log('Could not move the log to folder %s (check the link and that you can edit that folder): %s', folderId, e);
  }
}

function folderIdFrom_(value) {
  const v = String(value || '').trim();
  if (!v || /^PASTE_/.test(v)) return '';
  const m = v.match(/folders\/([\w-]+)/) || v.match(/[?&]id=([\w-]+)/);
  return m ? m[1] : v;
}

function appendLog_(rows) {
  if (!rows.length) return;
  const sheet = getLogSpreadsheet_().getSheetByName('Log');
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
}

function deleteTriggersFor_(fn) {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === fn)
    .forEach(t => ScriptApp.deleteTrigger(t));
}

function parseDate_(ymd) {
  const [y, m, d] = ymd.split('/').map(Number);
  return new Date(y, m - 1, d);
}