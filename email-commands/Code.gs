/**
 * Email → website updater for chloericeball/standup (shows.json).
 *
 * Send a natural-language email to your command alias (see README) describing
 * one or more shows to add, edit, or remove. This script reads it, asks Gemini
 * to turn it into a list of structured commands, applies each one to the
 * shows.json array with plain array operations (never lets the model touch the
 * file directly), and commits the result to GitHub in a single commit. Commands
 * are applied independently: the ones that work are committed together, and the
 * reply email lists any that were skipped (bad match, missing field, ambiguous)
 * so you can re-send just those. Only if none of them work is nothing committed.
 * Show numbers are reassigned by date on every change (earliest = #1), so
 * slotting a show between two existing dates renumbers the rest. shows.html
 * renders itself from that file at load time, so nothing else needs to change.
 * You always get a reply email confirming what happened, or explaining why
 * nothing changed.
 *
 * Setup: see README.md in this folder.
 */

const LABEL_DONE = 'Website-Update/Processed';
const LABEL_FAILED = 'Website-Update/Failed';
const LABEL_RETRYING = 'Website-Update/Retrying';

// A transient failure (Gemini/GitHub rate-limited or briefly down) is
// retried on the next 10-minute trigger run instead of being given up on
// immediately. Capped at MAX_RETRY_ATTEMPTS (~2 hours at that interval) so a
// persistently broken command doesn't retry silently forever.
const MAX_RETRY_ATTEMPTS = 12;
const RETRY_COUNTS_PROP = 'RETRY_COUNTS';

// ── Entry point (run on a time-driven trigger) ─────────────────────────────

function processCommandEmails() {
  const props = PropertiesService.getScriptProperties();
  const trustedSender = requireProp_(props, 'TRUSTED_SENDER');
  const alias = requireProp_(props, 'COMMAND_ALIAS');

  ensureLabels_();
  const doneLabel = GmailApp.getUserLabelByName(LABEL_DONE);
  const failedLabel = GmailApp.getUserLabelByName(LABEL_FAILED);
  const retryingLabel = GmailApp.getUserLabelByName(LABEL_RETRYING);

  // Already-labeled threads (handled by a previous run) are excluded here, so
  // this doesn't depend on read/unread status at all — opening or starring
  // the email has no effect on whether it gets (re)processed. A thread tagged
  // Retrying is deliberately NOT excluded — it needs to come back up so the
  // next run can try it again.
  const query = 'to:(' + alias + ') from:(' + trustedSender + ') newer_than:7d ' +
    '-label:' + LABEL_DONE + ' -label:' + LABEL_FAILED;
  const threads = GmailApp.search(query, 0, 20);

  threads.forEach(thread => {
    thread.getMessages().forEach(message => {
      const messageId = message.getId();
      try {
        handleMessage_(message, props);
        clearRetryCount_(props, messageId);
        message.markRead();
        thread.removeLabel(retryingLabel);
        thread.addLabel(doneLabel);
      } catch (err) {
        if (err.retryable) {
          const attempts = bumpRetryCount_(props, messageId);
          if (attempts < MAX_RETRY_ATTEMPTS) {
            thread.addLabel(retryingLabel);
            return; // leave unlabeled as Done/Failed so the next run retries it
          }
        }
        clearRetryCount_(props, messageId);
        message.markRead();
        thread.removeLabel(retryingLabel);
        thread.addLabel(failedLabel);
        GmailApp.sendEmail(
          trustedSender,
          'Website update NOT applied',
          'Your command could not be applied, so nothing changed on the site.\n\n' +
          'Reason: ' + err.message +
          (err.retryable ? '\n\n(This looked temporary, so it was retried automatically for about 2 hours before giving up — re-send it to try again.)' : '') +
          '\n\n---\nYour message:\n' + message.getPlainBody().slice(0, 1000)
        );
      }
    });
  });
}

function getRetryCounts_(props) {
  const raw = props.getProperty(RETRY_COUNTS_PROP);
  return raw ? JSON.parse(raw) : {};
}

function bumpRetryCount_(props, messageId) {
  const counts = getRetryCounts_(props);
  counts[messageId] = (counts[messageId] || 0) + 1;
  props.setProperty(RETRY_COUNTS_PROP, JSON.stringify(counts));
  return counts[messageId];
}

function clearRetryCount_(props, messageId) {
  const counts = getRetryCounts_(props);
  if (!(messageId in counts)) return;
  delete counts[messageId];
  props.setProperty(RETRY_COUNTS_PROP, JSON.stringify(counts));
}

// Tags an error as transient (rate limit / server hiccup) so the caller
// retries on the next trigger run instead of giving up immediately.
function retryableError_(code, message) {
  const err = new Error(message);
  err.retryable = (code === 429 || code >= 500);
  return err;
}

function handleMessage_(message, props) {
  const body = message.getPlainBody().trim();
  if (!body) throw new Error('Empty email body.');

  const file = getGithubFile_(props);
  const shows = JSON.parse(file.content);

  const command = extractCommand_(body, props, shows);

  const commands = command.commands || [];
  const clarification = command.clarification_needed;

  if (!commands.length) {
    throw new Error(clarification || "Didn't recognize this as a show add/edit/remove request.");
  }

  // Apply each command independently. A command that throws (bad match,
  // missing field) is recorded and skipped — the others still go through.
  let working = shows;
  const ops = [];
  const failures = [];
  const payEntries = [];
  commands.forEach(c => {
    try {
      let result;
      if (c.action === 'add_show') {
        result = addShow_(working, c.fields || {});
      } else if (c.action === 'edit_show') {
        result = editShow_(working, c);
      } else if (c.action === 'remove_show') {
        result = removeShow_(working, c);
      } else {
        throw new Error('Unknown action: ' + c.action);
      }
      working = result.shows;
      ops.push(result);
      // Fee is tracked privately (Pay sheet) and never written to shows.json.
      if (c.fields && c.fields.fee && result.show) {
        payEntries.push({
          date: result.show.date,
          name: result.show.name,
          venueName: result.show.venueName,
          fee: c.fields.fee
        });
      }
    } catch (err) {
      failures.push({ command: c, message: err.message });
    }
  });

  // Everything left undone: commands that failed to apply, plus anything
  // Gemini couldn't turn into a command in the first place.
  const skipped = failures.map(f => '- ' + describeCommandTarget_(f.command) + ': ' + f.message);
  if (clarification) skipped.push('- ' + clarification);

  if (!ops.length) {
    // Nothing applied — leave the thread as Failed and list every reason.
    throw new Error('None of the changes could be applied:\n' + skipped.join('\n'));
  }

  // Renumber every show by date (earliest = #1) so a show slotted between two
  // existing dates pushes the rest up, and recompute the coral/gold stripe.
  // Done once, after all commands, so any number the sender cited in the
  // email still refers to the show they were looking at.
  working = renumberByDate_(working);

  const summary = ops.map(describeOp_).join('; ');
  const newContent = JSON.stringify(working, null, 2) + '\n';
  commitGithubFile_(props, newContent, file.sha, summary);

  // Fee goes to a private Google Sheet, never to the public shows.json/site.
  if (payEntries.length) recordPay_(props, payEntries);

  const skippedBlock = skipped.length
    ? '\n\nNot applied (left unchanged) — re-send these on their own:\n' + skipped.join('\n')
    : '';
  const payBlock = payEntries.length
    ? '\n\nPay noted privately (not on the site):\n' +
      payEntries.map(p => '- ' + p.name + ' (' + p.date + '): ' + p.fee).join('\n')
    : '';

  const repo = props.getProperty('GITHUB_REPO');
  const branch = props.getProperty('GITHUB_BRANCH') || 'main';
  GmailApp.sendEmail(
    props.getProperty('TRUSTED_SENDER'),
    'Website updated: ' + summary,
    'Done.\n\n' + summary + skippedBlock + payBlock + '\n\n' +
    'The "#" is the current position by date and can shift when an earlier ' +
    'show is added — to change a show later, name it and give its date.\n\n' +
    'Live site: https://chloericeball.github.io/standup/shows.html\n' +
    'Commit history: https://github.com/' + repo + '/commits/' + branch
  );
}

// Describe one applied op for the commit message / confirmation email. Leads
// with name + date (stable) rather than the number (shifts on renumber).
function describeOp_(op) {
  if (op.kind === 'add') {
    return 'Added "' + op.show.name + '" (' + op.show.date + ') — now #' + op.show.number;
  }
  if (op.kind === 'edit') {
    const changedDesc = op.changed.length ? op.changed.join(', ') : 'pay noted privately';
    return 'Updated "' + op.show.name + '" (' + op.show.date + ') [' +
      changedDesc + '] — now #' + op.show.number;
  }
  return 'Removed "' + op.removed.name + '" (' + op.removed.date + ')';
}

// Describe an *attempted* command, for explaining what was skipped.
function describeCommandTarget_(c) {
  if (c.action === 'add_show') {
    const f = c.fields || {};
    return 'add "' + (f.name || '(unnamed)') + '"' + (f.date ? ' (' + f.date + ')' : '');
  }
  const verb = c.action === 'remove_show' ? 'remove ' : 'edit ';
  if (c.target_match_name) {
    return verb + '"' + c.target_match_name + '"' +
      (c.target_match_date ? ' (' + c.target_match_date + ')' : '');
  }
  if (c.target_show_number) return verb + '#' + c.target_show_number;
  return verb + '(unspecified show)';
}

// ── Gemini: natural language → structured command ──────────────────────────
// Free tier (aistudio.google.com/apikey) — no billing needed. Gemini only
// ever fills in this fixed schema; it never sees or edits shows.json itself.

// gemini-2.0-flash was retired; this now calls the newer Interactions API
// instead of the old generateContent endpoint. gemini-3.6-flash itself is
// one generation behind (Google's docs use gemini-3.8-flash in examples) —
// bump this if it gets retired too.
const GEMINI_MODEL = 'gemini-3.8-flash';

const COMMAND_SCHEMA = {
  type: 'object',
  properties: {
    clarification_needed: {
      type: ['string', 'null'],
      description: 'A short note about any part of the email you could NOT turn into a command (a show added with no name/resolvable date, or a change where you cannot tell which show is meant). Set it ALONGSIDE whatever commands you can still produce — do not leave commands empty just because one part is unclear. Null if everything parsed.'
    },
    commands: {
      type: 'array',
      description: 'One entry per distinct show add/edit/remove requested in the email; expand "both"/"all"/plurals into one entry per matching show. Empty only if nothing in the email is actionable.',
      items: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add_show', 'edit_show', 'remove_show'] },
          target_match_name: { type: ['string', 'null'], description: 'For edit_show/remove_show: the show name exactly as it appears in the list above. Primary way to identify the target.' },
          target_match_date: { type: ['string', 'null'], description: 'For edit_show/remove_show: the target show\'s date (YYYY-MM-DD) from the list above. Always set this alongside target_match_name.' },
          target_show_number: { type: ['integer', 'null'], description: 'For edit_show/remove_show: only when the email explicitly cites a #N. Site numbers renumber by date when an earlier show is added, so this is a fallback, not the primary handle.' },
          notes_mode: { type: ['string', 'null'], enum: ['append', 'replace', null], description: 'For edit_show when fields.notes is set: "append" when the email says to add a note (keep the show\'s existing notes and put the new one(s) after them); "replace" only when the email says to change/replace/set the notes.' },
          fields: {
            type: 'object',
            properties: {
              name: { type: ['string', 'null'], description: 'For add_show, optional — if the email never names the show, leave this null and a placeholder derived from the venue is used instead.' },
              date: { type: ['string', 'null'], description: 'ISO YYYY-MM-DD' },
              time: { type: ['string', 'null'], description: 'Display text, e.g. "8:00 PM" or "TBD"' },
              venueName: { type: ['string', 'null'] },
              venueUrl: { type: ['string', 'null'], description: 'Google Maps link or similar, only if stated' },
              ticketUrl: { type: ['string', 'null'] },
              notes: { type: ['array', 'null'], items: { type: 'string' } },
              fee: { type: ['string', 'null'], description: 'Pay/fee for this show if the email mentions one, free text as stated (e.g. "$150", "100 USD", "unpaid"). Never shown on the public site — recorded privately only. Null if not mentioned.' },
              hosting: { type: ['boolean', 'null'], description: 'True if the email says Chloe is hosting/MCing this show (e.g. "I\'m hosting", "I\'ll be the host", "co-hosting"). False if it says she is NOT hosting (a plain performer slot) or the show already has hosting:true on the site and the email removes that role. Null/omit if the email doesn\'t mention hosting at all — never guess.' }
            }
          }
        },
        required: ['action']
      }
    }
  },
  required: ['commands']
};

function extractCommand_(body, props, shows) {
  const apiKey = requireProp_(props, 'GEMINI_API_KEY');

  const listing = (shows || [])
    .map(function(s) { return '#' + s.number + ': ' + s.name + ' (' + s.date + ')'; })
    .join('\n');

  const today = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
  const system =
    'You convert a personal email into a structured command for updating a standup comedy show-listing webpage.\n' +
    'Here is the current list of shows on the site, as "#number: name (date)":\n' +
    listing + '\n\n' +
    'Rules:\n' +
    '- One email may ask for several changes. Put one entry in "commands" per distinct show being added, edited, or removed, in the order the email presents them. The changes are applied independently, so still emit the commands you are sure about even if another part of the email is unclear.\n' +
    '- If the email deliberately targets several shows at once ("both", "all", "every X show", or a plural like "the Tuesday shows"), expand it into one command per matching show, each pinned to that show\'s own target_match_date (and target_show_number if the email gives one). Do NOT ask for clarification merely because more than one show matches — only when you genuinely cannot tell which shows are meant.\n' +
    '- add_show requires a resolvable fields.date (absolute YYYY-MM-DD; relative dates like "next Friday" are fine to resolve using today\'s date). fields.name is NOT required — if the email never names the show, leave fields.name null rather than inventing one; a placeholder based on the venue is filled in automatically. If a show being added lacks a resolvable date, describe it in clarification_needed instead of emitting an add_show for it.\n' +
    '- edit_show and remove_show must identify a target. Identify it by setting BOTH target_match_name (the show name exactly as it appears in the list above) AND target_match_date (that show\'s YYYY-MM-DD from the list), matching even if the email\'s wording is approximate (plural/singular, partial name). Additionally set target_show_number only if the email explicitly cites a #N. Site show numbers renumber by date whenever an earlier show is added, so name+date is the reliable handle. If one change could refer to more than one show and you cannot tell which, describe just that change in clarification_needed and still emit the other commands.\n' +
    '- Do not chain commands that depend on each other within one email (e.g. adding a show and then editing that same just-added show) — describe that in clarification_needed instead.\n' +
    '- For edit_show with notes: set notes_mode to "append" when the email adds a note, and "replace" only when it explicitly changes or replaces the existing notes.\n' +
    '- If the email states what the show pays (a fee, flat rate, "unpaid", etc.), set fields.fee to that text on the add_show/edit_show command for that show. This is tracked privately and never appears on the site, so never skip or soften it, and never invent a fee that was not stated.\n' +
    '- If the email says Chloe is hosting/MCing a show (or explicitly says she is not, e.g. correcting an earlier add), set fields.hosting to true or false on that command. Leave it null/omitted if hosting is simply not mentioned — never infer it from the show\'s name or notes alone.\n' +
    '- Never invent venue names, URLs, or ticket links that are not stated or clearly implied in the email — leave those null rather than guessing.\n' +
    '- If the email is not a request to add/edit/remove any show, return an empty commands array and leave clarification_needed null.\n' +
    '- Today\'s date is ' + today + ' (Asia/Taipei), for resolving relative dates.';

  const url = 'https://generativelanguage.googleapis.com/v1beta/interactions';
  const resp = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': apiKey },
    payload: JSON.stringify({
      model: GEMINI_MODEL,
      input: body,
      system_instruction: system,
      response_format: { type: 'text', mime_type: 'application/json', schema: COMMAND_SCHEMA }
    }),
    muteHttpExceptions: true
  });

  const code = resp.getResponseCode();
  if (code !== 200) throw retryableError_(code, 'Gemini API error: ' + errorBodyMessage_(resp));
  const data = JSON.parse(resp.getContentText());
  const steps = data.steps || [];
  const outputStep = steps.find(s => s.type === 'model_output') || steps[steps.length - 1];
  const textPart = outputStep && (outputStep.content || []).find(c => c.type === 'text');
  const text = textPart && textPart.text;
  if (!text) throw new Error('Model did not return a structured command. Raw response: ' + resp.getContentText().slice(0, 500));
  const command = JSON.parse(text);
  command.commands = command.commands || [];
  command.commands.forEach(c => { c.fields = c.fields || {}; });
  return command;
}

// ── GitHub: read + commit shows.json ────────────────────────────────────

function getGithubFile_(props) {
  const repo = requireProp_(props, 'GITHUB_REPO');
  const path = requireProp_(props, 'GITHUB_FILE_PATH');
  const branch = props.getProperty('GITHUB_BRANCH') || 'main';
  const url = 'https://api.github.com/repos/' + repo + '/contents/' + path + '?ref=' + branch;
  const resp = UrlFetchApp.fetch(url, {
    headers: {
      Authorization: 'Bearer ' + requireProp_(props, 'GITHUB_TOKEN'),
      Accept: 'application/vnd.github+json'
    },
    muteHttpExceptions: true
  });
  const code = resp.getResponseCode();
  if (code !== 200) throw retryableError_(code, 'GitHub read failed: ' + errorBodyMessage_(resp));
  const data = JSON.parse(resp.getContentText());
  const content = Utilities.newBlob(Utilities.base64Decode(data.content.replace(/\n/g, ''))).getDataAsString('UTF-8');
  return { sha: data.sha, content };
}

function commitGithubFile_(props, newContent, sha, message) {
  const repo = requireProp_(props, 'GITHUB_REPO');
  const path = requireProp_(props, 'GITHUB_FILE_PATH');
  const branch = props.getProperty('GITHUB_BRANCH') || 'main';
  const url = 'https://api.github.com/repos/' + repo + '/contents/' + path;
  const encoded = Utilities.base64Encode(Utilities.newBlob(newContent, 'application/json').getBytes());
  const resp = UrlFetchApp.fetch(url, {
    method: 'put',
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + requireProp_(props, 'GITHUB_TOKEN'),
      Accept: 'application/vnd.github+json'
    },
    payload: JSON.stringify({
      message: 'Website update via email: ' + message,
      content: encoded,
      sha: sha,
      branch: branch
    }),
    muteHttpExceptions: true
  });
  const code = resp.getResponseCode();
  if (code !== 200) throw retryableError_(code, 'GitHub commit failed: ' + errorBodyMessage_(resp));
}

// Pulls a human-readable message out of an error response body, whether it's
// JSON ({error: {message}} or {message}) or a plain-text/HTML error page.
function errorBodyMessage_(resp) {
  const text = resp.getContentText();
  try {
    const data = JSON.parse(text);
    if (data && data.error && data.error.message) return data.error.message;
    if (data && data.message) return data.message;
  } catch (e) {
    // Not JSON (e.g. an HTML error page from a transient 5xx) — fall through.
  }
  return text.slice(0, 500);
}

// ── shows.json editing (plain array operations) ────────────────────────────

function findTargetShow_(shows, command) {
  const byNumber = command.target_show_number
    ? shows.find(s => s.number === command.target_show_number)
    : null;

  let byName = null;
  if (command.target_match_name) {
    const needle = command.target_match_name.toLowerCase();
    byName = shows.filter(s => s.name.toLowerCase().includes(needle));
    if (command.target_match_date) {
      const withDate = byName.filter(s => s.date === command.target_match_date);
      if (withDate.length) byName = withDate;
    }
  }

  // Prefer the name/date match — it survives renumbering. The number is only a
  // fallback, and a tie-breaker when a name matches more than one show.
  if (byName && byName.length === 1) return byName[0];
  if (byName && byName.length > 1) {
    if (byNumber && byName.indexOf(byNumber) !== -1) return byNumber;
    const found = byName.map(s => '"' + s.name + '" (' + s.date + ')').join(', ');
    throw new Error('More than one show matches "' + command.target_match_name +
      '": ' + found + ' — please give the exact name and date.');
  }

  if (byNumber) return byNumber;

  if (command.target_show_number) {
    throw new Error('Could not find show #' + command.target_show_number +
      '. Numbers shift when an earlier show is added — try the show name and date.');
  }
  if (command.target_match_name) {
    throw new Error('Could not find a show matching "' + command.target_match_name + '".');
  }
  throw new Error('Could not tell which show to change — include the show name and date.');
}

function addShow_(shows, fields) {
  if (!fields.date) throw new Error('Missing show date.');
  // number/color are placeholders; renumberByDate_ sets the real values once
  // all commands in the email have been applied.
  const venueName = resolveVenueName_(shows, fields.venueName) || 'TBD';
  // No name given by the email: fall back to a venue-based placeholder
  // (checked against the raw field, not the TBD-defaulted venueName above,
  // so a nameless+venueless show gets "Show" rather than "TBD show").
  const name = fields.name || (fields.venueName ? venueName + ' show' : 'Show');
  const show = {
    number: 0,
    color: 'coral',
    name: name,
    instagram: null,
    date: fields.date,
    time: fields.time || null,
    venueName: venueName,
    venueUrl: fields.venueUrl || findVenueUrl_(shows, venueName),
    ticketUrl: fields.ticketUrl || null,
    notes: fields.notes || [],
    video: null,
    hosting: fields.hosting === true
  };
  return { shows: shows.concat([show]), kind: 'add', show: show };
}

// The email doesn't always repeat a venue's map link once it's been given
// before — reuse it from the most recent past show at the same venue
// (case-insensitive) if the email didn't state one itself.
function findVenueUrl_(shows, venueName) {
  if (!venueName || venueName === 'TBD') return null;
  const needle = venueName.toLowerCase();
  const matches = shows.filter(s => s.venueUrl && s.venueName && s.venueName.toLowerCase() === needle);
  if (!matches.length) return null;
  matches.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
  return matches[0].venueUrl;
}

// Strip everything but letters/digits (keeps CJK etc., drops spaces,
// apostrophes — straight or curly — punctuation) so "Faker's" and
// "Faker’s Comedy Club" compare equal up to the common prefix.
function normalizeVenueKey_(s) {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

// Existing venueName values on the site, most-used first, so a tie between
// two near-identical spellings resolves to the one already established.
function knownVenueNames_(shows) {
  const counts = {};
  shows.forEach(s => {
    if (s.venueName && s.venueName !== 'TBD') counts[s.venueName] = (counts[s.venueName] || 0) + 1;
  });
  return Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
}

// An email rarely repeats a venue's full name ("Faker's" for "Faker's Comedy
// Club", "Two Three" for "Two Three Comedy") — if the given text is (up to
// spelling/punctuation) a prefix of an existing venue name on the site, or
// vice versa, reuse that venue's exact existing spelling instead of adding a
// near-duplicate. A genuinely new venue (no existing prefix match) passes
// through unchanged.
function resolveVenueName_(shows, rawName) {
  if (!rawName) return rawName;
  const needle = normalizeVenueKey_(rawName);
  if (needle.length < 3) return rawName;
  for (const name of knownVenueNames_(shows)) {
    const hay = normalizeVenueKey_(name);
    if (hay === needle) return name;
  }
  for (const name of knownVenueNames_(shows)) {
    const hay = normalizeVenueKey_(name);
    if (hay.length >= 3 && (hay.indexOf(needle) === 0 || needle.indexOf(hay) === 0)) return name;
  }
  return rawName;
}

function editShow_(shows, command) {
  const target = findTargetShow_(shows, command);
  const f = command.fields || {};
  const changed = [];
  ['name', 'date', 'time', 'venueName', 'venueUrl', 'ticketUrl', 'notes', 'hosting'].forEach(key => {
    if (f[key] !== undefined && f[key] !== null) {
      // "Add a note" must keep the notes already on the show, not overwrite them;
      // venueName is resolved to an existing venue's spelling where it matches.
      target[key] = key === 'notes' && command.notes_mode !== 'replace'
        ? (target.notes || []).concat(f.notes.filter(n => (target.notes || []).indexOf(n) === -1))
        : key === 'venueName' ? resolveVenueName_(shows, f.venueName)
        : f[key];
      changed.push(key);
    }
  });
  // A fee-only edit is valid (recorded privately below) even though it
  // doesn't touch any field on the public show record.
  if (!changed.length && !f.fee) throw new Error('Nothing to change was specified.');
  return { shows: shows, kind: 'edit', show: target, changed: changed };
}

function removeShow_(shows, command) {
  const target = findTargetShow_(shows, command);
  return {
    shows: shows.filter(s => s !== target),
    kind: 'remove',
    removed: { name: target.name, date: target.date }
  };
}

/**
 * Sort every show by date then time (earliest = #1), reassigning number and
 * the coral/gold stripe to match. Returns a new array in that order, so
 * shows.json is stored chronologically too — not just as rendered by
 * shows.html, which re-sorts by date on load regardless. Undated shows sort
 * last; same-date shows without a parseable time sort after same-date shows
 * that have one.
 */
function renumberByDate_(shows) {
  const sorted = shows.slice().sort((a, b) => {
    const da = a.date || '9999-12-31';
    const db = b.date || '9999-12-31';
    if (da !== db) return da < db ? -1 : 1;
    return timeToMinutes_(a.time) - timeToMinutes_(b.time);
  });
  sorted.forEach((s, i) => {
    s.number = i + 1;
    s.color = ['coral', 'gold'][(i + 1) % 2];
  });
  return sorted;
}

/**
 * Minutes since midnight for a show's start time, used to break same-date
 * ties in renumberByDate_. Handles "9pm", "9:30 PM", and ranges like
 * "8:00 PM - 9:00 PM" (uses the range's start). Missing or unparseable
 * times sort after (Infinity) so they don't jump ahead of timed shows on
 * the same date.
 */
function timeToMinutes_(time) {
  if (!time) return Infinity;
  const match = time.match(/(\d{1,2})(?::(\d{2}))?\s*([ap])m/i);
  if (!match) return Infinity;
  let hour = parseInt(match[1], 10) % 12;
  const minute = match[2] ? parseInt(match[2], 10) : 0;
  if (match[3].toLowerCase() === 'p') hour += 12;
  return hour * 60 + minute;
}

// ── Private pay tracking (Google Sheet, never committed to GitHub) ────────

const PAY_SHEET_PROP = 'PAY_SHEET_ID';

// Creates the private pay-tracking Sheet on first use and remembers its id
// in Script Properties. Only this script (running as you) can read it — it
// never touches the public repo.
function ensurePaySheet_(props) {
  const existingId = props.getProperty(PAY_SHEET_PROP);
  if (existingId) {
    try {
      return SpreadsheetApp.openById(existingId);
    } catch (err) {
      // Fall through and recreate if the stored id no longer resolves
      // (e.g. the sheet was deleted).
    }
  }
  const ss = SpreadsheetApp.create('Standup Pay Tracker');
  const sheet = ss.getSheets()[0];
  sheet.setName('Pay');
  sheet.appendRow(['Date', 'Show', 'Venue', 'Fee', 'Paid?']);
  sheet.setFrozenRows(1);
  props.setProperty(PAY_SHEET_PROP, ss.getId());
  Logger.log('Created private pay tracker: %s', ss.getUrl());
  return ss;
}

function recordPay_(props, entries) {
  const ss = ensurePaySheet_(props);
  const sheet = ss.getSheetByName('Pay') || ss.getSheets()[0];
  entries.forEach(e => sheet.appendRow([e.date, e.name, e.venueName || '', e.fee, '']));
}

// ── Helpers ─────────────────────────────────────────────────────────────

function requireProp_(props, key) {
  const v = props.getProperty(key);
  if (!v) throw new Error('Missing script property: ' + key + '. Set it in Project Settings > Script Properties.');
  return v;
}

function ensureLabels_() {
  [LABEL_DONE, LABEL_FAILED, LABEL_RETRYING].forEach(name => {
    if (!GmailApp.getUserLabelByName(name)) GmailApp.createLabel(name);
  });
}

// ── One-time setup helpers (run manually from the Apps Script editor) ─────

/** Run once after filling in Script Properties, to create labels + trigger. */
function setup() {
  const props = PropertiesService.getScriptProperties();
  ensureLabels_();
  recreateTrigger_();
  recreateMonthlyReminderTrigger_();
  const paySheet = ensurePaySheet_(props);
  Logger.log('Setup complete. Private pay tracker: %s', paySheet.getUrl());
  Logger.log('Send a test command email, then wait for the trigger (or run processCommandEmails manually).');
}

function recreateTrigger_() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'processCommandEmails')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('processCommandEmails').timeBased().everyMinutes(10).create();
}

function recreateMonthlyReminderTrigger_() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'sendMonthlyReminder')
    .forEach(t => ScriptApp.deleteTrigger(t));
  // The 25th gives about a week's notice before next month starts.
  ScriptApp.newTrigger('sendMonthlyReminder').timeBased().onMonthDay(25).atHour(9).create();
}

/**
 * Runs monthly (the 25th, see recreateMonthlyReminderTrigger_). Emails you
 * next month's shows from shows.json and asks whether you want to tell your
 * mailing list about them — it only ever asks; it never emails the mailing
 * list itself, since that's a separate, deliberate action on your end.
 */
function sendMonthlyReminder() {
  const props = PropertiesService.getScriptProperties();
  const trustedSender = requireProp_(props, 'TRUSTED_SENDER');

  const file = getGithubFile_(props);
  const shows = JSON.parse(file.content);

  const todayStr = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
  const year = parseInt(todayStr.slice(0, 4), 10);
  const month = parseInt(todayStr.slice(5, 7), 10); // 1-12, this month
  const next = month === 12 ? { y: year + 1, m: 1 } : { y: year, m: month + 1 };
  const after = next.m === 12 ? { y: next.y + 1, m: 1 } : { y: next.y, m: next.m + 1 };
  const pad2 = n => (n < 10 ? '0' + n : '' + n);
  const monthStart = next.y + '-' + pad2(next.m) + '-01';
  const monthEndExclusive = after.y + '-' + pad2(after.m) + '-01'; // first day of the month after next

  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
  const monthLabel = monthNames[next.m - 1] + ' ' + next.y;

  const upcoming = shows
    .filter(s => s.date && s.date >= monthStart && s.date < monthEndExclusive)
    .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

  const list = upcoming.length
    ? upcoming.map(s => '- ' + s.date + ': ' + s.name + (s.venueName && s.venueName !== 'TBD' ? ' @ ' + s.venueName : '')).join('\n')
    : '(Nothing listed for ' + monthLabel + ' yet.)';

  GmailApp.sendEmail(
    trustedSender,
    monthLabel + ' shows — tell your mailing list?',
    'Here\'s what\'s on the site for ' + monthLabel + ':\n\n' + list + '\n\n' +
    'Want to send your mailing list something about these before the month starts?\n\n' +
    'Live site: https://chloericeball.github.io/standup/shows.html'
  );
}

/** Run manually to sanity-check GitHub + Gemini credentials without touching any email. */
function testConnections() {
  const props = PropertiesService.getScriptProperties();
  const file = getGithubFile_(props);
  const shows = JSON.parse(file.content);
  Logger.log('GitHub read OK, shows.json has %s shows, sha %s', shows.length, file.sha);

  const command = extractCommand_('Add a show called Test Show on 2099-01-01, no venue yet.', props, shows);
  Logger.log('Gemini extraction OK: %s', JSON.stringify(command));
}
