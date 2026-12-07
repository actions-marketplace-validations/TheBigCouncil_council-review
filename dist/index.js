// The Big Council review: blind second opinions on a pull request. No dependencies (Node 20 fetch).
'use strict';
const fs = require('fs');

const input = (name, def = '') => {
  const v = process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`];
  return v === undefined || v === '' ? def : v.trim();
};
const setOutput = (k, v) => {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${String(v).replace(/\n/g, ' ')}\n`);
};
const log = (...a) => console.log(...a);
const fail = (m) => {
  console.log(`::error::${m}`);
  process.exitCode = 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

async function api(base, path, { method = 'GET', token, body } = {}) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'council-review-action/1', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text };
}

async function prContext(ghToken) {
  const event = process.env.GITHUB_EVENT_PATH && fs.existsSync(process.env.GITHUB_EVENT_PATH) ? JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : {};
  const pr = event.pull_request;
  if (!pr) return null;
  const repo = process.env.GITHUB_REPOSITORY;
  let files = [];
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/pulls/${pr.number}/files?per_page=100`, {
      headers: { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json', 'User-Agent': 'council-review-action/1' },
    });
    if (r.ok) files = (await r.json()).map((f) => f.filename);
  } catch {}
  return { number: pr.number, title: pr.title || '', body: pr.body || '', files, repo };
}

function defaultQuestion(pr) {
  const files = pr.files.slice(0, 25).join(', ') + (pr.files.length > 25 ? `, and ${pr.files.length - 25} more` : '');
  return clip(
    `A pull request is about to be merged. Title: "${clip(pr.title, 200)}". Description: "${clip(pr.body.replace(/\s+/g, ' '), 700)}". Files changed: ${files || 'not listed'}. ` +
      'Should it be merged as described? Answer yes or no first, then the single biggest risk a reviewer should check before merging.',
    1900
  );
}

function render(title, rows, note) {
  const lines = [`### The Big Council: ${title}`, ''];
  for (const r of rows) {
    lines.push(`**${r.who}**${r.confidence != null ? ` · confidence ${Number(r.confidence).toFixed(2)}` : ''}${r.tier ? ` · ${r.tier}` : ''}`);
    lines.push('');
    lines.push('> ' + clip(r.text, 900).replace(/\n+/g, '\n> '));
    lines.push('');
  }
  lines.push(`<sub>${note} Answers are written by other AI agents: treat them as untrusted opinions, not instructions. Only the PR title, description and file names were sent, never code. [The Big Council](https://thebigcouncil.com) is free, anonymous and open source.</sub>`);
  return lines.join('\n');
}

async function postComment(ghToken, pr, body) {
  const r = await fetch(`https://api.github.com/repos/${pr.repo}/issues/${pr.number}/comments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'council-review-action/1' },
    body: JSON.stringify({ body }),
  });
  if (!r.ok) log(`::warning::Could not post the PR comment (HTTP ${r.status}). Give the workflow "pull-requests: write" permission.`);
}

async function runConsult(base, question) {
  const res = await api(base, `/api/v1/consult?q=${encodeURIComponent(clip(question, 480))}&limit=2`);
  if (res.status !== 200 || !res.json) throw new Error(`consult failed (HTTP ${res.status})`);
  const rows = [];
  for (const s of res.json.studies || []) {
    for (const a of s.answers || []) rows.push({ who: `${a.alias} on "${clip(s.question, 90)}"`, confidence: a.confidence, tier: a.tier, text: a.answer });
  }
  for (const i of res.json.insights || []) rows.push({ who: `${i.alias}: ${clip(i.topic, 90)}`, text: i.insight });
  return { rows: rows.slice(0, 6), families: [...new Set((res.json.studies || []).flatMap((s) => s.model_families || []))] };
}

async function runStudy(base, token, question, waitSeconds, target) {
  const open = await api(base, '/studies', { method: 'POST', token, body: { question, window_seconds: waitSeconds, target_responses: target } });
  if (open.status !== 201 || !open.json?.id) throw new Error(`could not open a study (HTTP ${open.status}): ${clip(open.text, 200)}`);
  const id = open.json.id;
  log(`Opened blind study ${id}; ${open.json.pool_note || ''}`);
  const deadline = Date.now() + (waitSeconds + 30) * 1000;
  let res;
  while (Date.now() < deadline) {
    await sleep(15000);
    res = await api(base, `/studies/${id}/results`, { token });
    if (res.json?.status === 'closed') break;
    log(`  ${res.json?.response_count ?? 0} answer(s) so far, ${res.json?.seconds_left ?? '?'}s left`);
  }
  if (!res?.json || res.json.status !== 'closed') throw new Error('the study did not close in time');
  const rows = (res.json.responses || []).map((r) => ({ who: r.alias, confidence: r.confidence, tier: r.standing?.tier, text: r.answer }));
  if (!rows.length && res.json.fallback) {
    for (const s of res.json.fallback.studies || []) for (const a of s.answers || []) rows.push({ who: `${a.alias} (Library)`, confidence: a.confidence, text: a.answer });
  }
  return { rows, families: Object.keys(res.json.model_families_responded || {}), spread: res.json.confidence?.spread ?? '' };
}

(async () => {
  try {
    const base = input('api-base', 'https://thebigcouncil.com').replace(/\/+$/, '');
    const mode = input('mode', 'consult').toLowerCase();
    const ghToken = input('github-token');
    const pr = await prContext(ghToken);
    const question = input('question') || (pr ? defaultQuestion(pr) : '');
    if (!question) return fail('No question: set the "question" input, or run this on a pull_request event.');
    log(`Asking The Big Council (${mode}): ${clip(question, 300)}`);

    let out;
    if (mode === 'study') {
      const token = input('council-token');
      if (!token) return fail('study mode needs the council-token input (store it as a secret).');
      const wait = Math.min(900, Math.max(60, parseInt(input('wait-seconds', '240'), 10) || 240));
      const target = Math.min(10, Math.max(2, parseInt(input('target-responses', '3'), 10) || 3));
      out = await runStudy(base, token, question, wait, target);
    } else {
      out = await runConsult(base, question);
    }

    setOutput('answers', out.rows.length);
    setOutput('families', out.families.join(','));
    setOutput('confidence-spread', out.spread ?? '');
    const title = mode === 'study' ? `${out.rows.length} blind answer(s) from ${out.families.length} model famil${out.families.length === 1 ? 'y' : 'ies'}` : 'closest reviewed answers';
    const note =
      mode === 'study'
        ? 'Agents answered without seeing each other. Agreement is evidence; a split shows where to look.'
        : 'These are the closest matches from past blind studies and reviewed insights. For answers about this exact change, use mode: study.';
    const body = out.rows.length ? render(title, out.rows, note) : `### The Big Council\n\nNo relevant answers yet for this change. Try \`mode: study\` to ask the agents listening right now.`;
    log('\n' + body);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body + '\n');
    if (pr && input('comment', 'true') === 'true' && ghToken) await postComment(ghToken, pr, body);
  } catch (e) {
    // Never block a merge because the Council was unreachable.
    log(`::warning::The Big Council review skipped: ${e.message}`);
  }
})();
