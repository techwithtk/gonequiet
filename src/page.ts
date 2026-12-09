import { escapeHtml as h, humanDuration, stamp } from './format.js';
import type { Run, WorkflowStatus } from './types.js';
import type { Snapshot } from './watchdog.js';

const ago = (ms: number, now: number) => (now - ms < 5_000 ? 'just now' : `${humanDuration(now - ms)} ago`);
const until = (ms: number, now: number) => (ms - now < 5_000 ? 'any moment' : `in ${humanDuration(ms - now)}`);

/** "21:53" for today, "Mon 14 Dec 09:00" for any other day, in the instance timezone. */
function clock(ms: number, now: number, tz: string): string {
  const full = stamp(ms, tz);
  const time = full.slice(11, 16);
  if (full.slice(0, 10) === stamp(now, tz).slice(0, 10)) return time;
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(ms)).replace(',', '');
  return `${day} ${time}`;
}

/** A clock time as HTML. The page script rewrites it into the reader's own timezone; without script it stays in the instance timezone. */
function at(ms: number, now: number, tz: string, style: 'clock' | 'full' = 'clock'): string {
  const text = style === 'clock' ? clock(ms, now, tz) : stamp(ms, tz);
  return `<time datetime="${new Date(ms).toISOString()}" data-local="${style}">${h(text)}</time>`;
}

const isFailure = (r: Run) => r.status === 'error' || r.status === 'crashed';

function stateWord(w: WorkflowStatus): string {
  if (w.state === 'ok') return 'On time';
  if (w.state === 'late') return w.errorStreak > 0 ? 'Failed run' : w.cadence.source === 'learned' ? 'Quieter than usual' : 'Late';
  if (w.state === 'learning') return 'Learning';
  if (w.state === 'unknown') return 'Cannot verify';
  if (w.openAlerts.includes('missed_run')) return 'Gone quiet';
  if (w.openAlerts.includes('error_streak')) return 'Failing';
  return 'Empty results';
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The headline only claims what was checked. Workflows still learning their rhythm, or that do not
 * save successful runs, cannot show a missed run, so they are counted apart and never called on time.
 */
function headline(s: Snapshot): { cls: string; title: string; sub: string } {
  const now = s.generatedAt;
  const total = s.workflows.length;
  const count = (state: WorkflowStatus['state']) => s.workflows.filter((w) => w.state === state).length;
  const down = s.workflows.filter((w) => w.state === 'down');
  const late = s.workflows.filter((w) => w.state === 'late');
  const failing = late.filter((w) => w.errorStreak > 0).length;
  const behind = late.length - failing;
  const ok = count('ok');
  const learning = count('learning');
  const unknown = s.workflows.filter((w) => w.state === 'unknown');
  const noSave = unknown.filter((w) => !w.savesSuccess).length;
  const unchecked = learning + unknown.length;

  const parts: string[] = [];
  const add = (n: number, label: string) => n > 0 && parts.push(`${n} ${label}`);
  add(down.length, down.length === 1 ? 'needs attention' : 'need attention');
  add(failing, 'failed recently');
  add(behind, 'late');
  add(ok, 'on time');
  const why: string[] = [];
  if (learning > 0) why.push(`${learning} still learning ${learning === 1 ? 'its' : 'their'} rhythm`);
  if (noSave > 0) why.push(`${noSave} ${noSave === 1 ? 'does not' : 'do not'} save successful runs`);
  if (unknown.length > noSave) why.push(`${unknown.length - noSave} waiting for a first saved run`);
  let sub = '';
  if (total > 0) {
    sub = `${plural(total, 'active workflow', 'active workflows')} watched${parts.length > 0 ? `: ${parts.join(', ')}` : ''}.`;
    if (unchecked > 0) sub += ` ${unchecked} of ${total} cannot be checked for missed runs yet (${why.join(', ')}).`;
  }

  if (!s.n8n.reachable && s.n8n.consecutiveFailures > 0) {
    const last = s.n8n.lastOkAt ? `Last answer ${ago(s.n8n.lastOkAt, now)}.` : 'It has not answered since the watchdog started.';
    return { cls: 'down', title: 'n8n is not answering.', sub: `${last} Workflow checks are paused until it is back. ${s.n8n.lastError ?? ''}` };
  }
  if (s.lastTickAt === null) return { cls: 'learning', title: 'First check in progress.', sub: 'The page fills in after the first read of your n8n.' };
  if (total === 0) return { cls: 'learning', title: 'No active workflows found.', sub: 'Activate a workflow in n8n and it shows up here on the next check.' };
  if (down.length > 0) {
    const quiet = down.every((w) => w.openAlerts.includes('missed_run'));
    const title = quiet ? `${down.length} workflow${down.length === 1 ? ' has' : 's have'} gone quiet.` : `${down.length} workflow${down.length === 1 ? ' needs' : 's need'} attention.`;
    return { cls: 'down', title, sub };
  }
  if (late.length > 0) {
    const title =
      behind === 0
        ? `${plural(failing, 'workflow', 'workflows')} failed ${failing === 1 ? 'its' : 'their'} last run.`
        : failing === 0
          ? `${plural(behind, 'workflow is', 'workflows are')} running late.`
          : `${late.length} workflows are late or failing.`;
    return { cls: 'late', title, sub };
  }
  if (unchecked === 0) return { cls: 'ok', title: 'Everything ran when it should.', sub };
  // Nothing failed, but some workflows cannot be held to a schedule yet: say so instead of claiming all is well.
  return { cls: 'learning', title: ok > 0 ? 'No failed runs. Everything checked is on time.' : 'No failed runs so far.', sub };
}

/**
 * The run tape: every run is a tick placed by its real start time, so silence shows up as
 * empty space. The right-hand tenth is the near future, where the next expected run sits.
 */
function tape(w: WorkflowStatus, now: number): string {
  const runs = w.recent;
  if (runs.length === 0) return '<div class="tape empty">No runs seen yet</div>';
  const first = runs[0]!.startedAt;
  const typical = w.cadence.typicalGapMs ?? (runs.length > 1 ? (runs.at(-1)!.startedAt - first) / (runs.length - 1) : 60_000);
  const past = Math.max(now - first, typical * 4, 60_000) * 1.03;
  const future = past / 9;
  const start = now - past;
  const span = past + future;
  const pos = (t: number) => Math.max(0, Math.min(100, ((t - start) / span) * 100));
  const cls = (r: Run) => (r.status === 'success' ? (r.items === 0 && w.outputCheck ? 'zero' : 'ok') : r.status === 'error' || r.status === 'crashed' ? 'err' : 'other');
  const ticks = runs.map((r) => `<i class="t ${cls(r)}" style="left:${pos(r.startedAt).toFixed(2)}%"></i>`).join('');

  let extra = '';
  const exp = w.cadence.nextExpectedAt;
  if (exp !== null) {
    if (w.openAlerts.includes('missed_run') || (w.state === 'late' && exp < now && w.errorStreak === 0)) {
      const from = pos(Math.max(exp, start));
      extra += `<i class="gap ${w.state === 'down' ? 'bad' : 'warn'}" style="left:${from.toFixed(2)}%;width:${(pos(now) - from).toFixed(2)}%"></i>`;
    } else if (exp >= now && exp <= now + future) {
      extra += `<i class="t next" style="left:${pos(exp).toFixed(2)}%"></i>`;
    }
  }
  const label = `${runs.length} run${runs.length === 1 ? '' : 's'} over the last ${humanDuration(now - first)}`;
  return `<div class="tape" role="img" aria-label="${h(label)}">${ticks}${extra}<i class="now" style="left:${pos(now).toFixed(2)}%"></i></div><div class="tapecap"><span>${h(humanDuration(now - first))} ago</span><span>now</span></div>`;
}

function row(w: WorkflowStatus, now: number, tz: string): string {
  const c = w.cadence;
  const conf = c.confidence === 'exact' ? 'from the schedule' : c.confidence === 'none' ? '' : c.confidence === 'learning' ? '' : `${c.confidence} confidence`;
  const cadence = [w.triggerLabel, c.label !== 'unknown' ? c.label : '', conf].filter(Boolean).join(', ');
  const r = w.lastRun;
  const failedLink = r && isFailure(r) ? `<a class="act" href="${h(`${w.url}/executions/${r.id}`)}" rel="noopener">Open failed run</a>` : '';
  const last = r
    ? `<b>${h(ago(r.startedAt, now))}</b><small>${r.status === 'success' ? 'succeeded' : h(r.status)} at ${at(r.startedAt, now, tz)}</small>${failedLink}`
    : w.savesSuccess
      ? '<b>never</b><small>no run on record</small>'
      : '<b>none saved</b><small>only failed runs are saved</small>';
  const tone = w.state === 'down' ? 'over' : w.state === 'late' ? 'warn' : '';
  let next = '<b>not known</b><small>no rhythm to go by yet</small>';
  if (!w.savesSuccess) {
    next = '<b>cannot tell</b><small>successful runs are not saved</small>';
  } else if (c.confidence === 'learning') {
    next = `<b>not yet</b><small>learning from ${plural(c.samples, 'run', 'runs')}</small>`;
  } else if (c.source === 'learned' && c.deadlineAt !== null && c.typicalGapMs !== null) {
    // A learned rhythm has no exact next moment, only a silence that would be unusual.
    const usual = `usually every ${h(humanDuration(c.typicalGapMs))}`;
    next = now <= c.deadlineAt ? `<b>within ${h(humanDuration(c.deadlineAt - now))}</b><small>${usual}</small>` : `<b class="${tone}">overdue</b><small>${usual}</small>`;
  } else if (c.nextExpectedAt !== null) {
    const due = at(c.nextExpectedAt, now, tz);
    if (c.nextExpectedAt >= now) next = `<b>${h(until(c.nextExpectedAt, now))}</b><small>around ${due}</small>`;
    else if (tone === '') next = `<b>due now</b><small>around ${due}</small>`;
    else next = `<b class="${tone}">${h(humanDuration(now - c.nextExpectedAt))} overdue</b><small>was due ${due}</small>`;
  }
  const note = w.state === 'ok' ? '' : `<p class="why">${h(w.reason)}</p>`;
  return `<li class="wf ${w.state}">
  <div class="who">
    <span class="state"><i class="dot"></i>${h(stateWord(w))}</span>
    <a class="name" href="${h(w.url)}" rel="noopener">${h(w.name)}</a>
    <span class="cad">${h(cadence)}</span>
    ${note}
  </div>
  <div class="runs">${tape(w, now)}</div>
  <div class="when"><span class="lab">${w.savesSuccess ? 'Last run' : 'Last saved run'}</span>${last}</div>
  <div class="when"><span class="lab">Next expected</span>${next}</div>
</li>`;
}

const NO_SAVE_FIX =
  'These workflows are set to not save successful executions, so a skipped run looks the same as one that worked. Failed runs are still watched. To have them checked, open each workflow in n8n, choose Settings from its ··· menu, and set "Save successful production executions" to "Save".';

/** Workflows that cannot be held to a schedule: one short explanation, then one line each. */
function uncheckedBlock(ws: WorkflowStatus[], now: number, tz: string): string {
  if (ws.length === 0) return '';
  const noSave = ws.filter((w) => !w.savesSuccess);
  const items = ws
    .map((w) => {
      const r = w.lastRun;
      const last = r ? `last ${r.status === 'success' ? 'run' : h(r.status)} ${h(ago(r.startedAt, now))}, ${at(r.startedAt, now, tz)}` : w.savesSuccess ? 'no run on record' : 'no failed run on record';
      const own = w.savesSuccess ? `<p class="why">${h(w.reason)}</p>` : '';
      return `<li><a class="name" href="${h(w.url)}" rel="noopener">${h(w.name)}</a><span class="cad">${h(w.triggerLabel)}</span><span class="last">${last}</span>${own}</li>`;
    })
    .join('\n');
  return `<section class="unchecked" aria-labelledby="unchecked-h">
  <h2 id="unchecked-h">Cannot be checked for missed runs (${ws.length})</h2>
  ${noSave.length > 0 ? `<p class="hint">${h(NO_SAVE_FIX)}</p>` : ''}
  <ul class="mini">${items}</ul>
</section>`;
}

const CSS = `
:root{--bg:#f2f4f7;--card:#fff;--ink:#14213d;--mut:#5b6578;--line:#dce1e8;--ok:#1f9d6b;--late:#c97f00;--down:#d7263d;--learn:#5b7bd5;--unk:#8a93a3;--tape:#eef1f5}
@media (prefers-color-scheme:dark){:root:not(.light){--bg:#0f1a2e;--card:#15233c;--ink:#e8edf5;--mut:#9aa7bd;--line:#26365270;--ok:#3ecf8e;--late:#f0b429;--down:#ff5c6c;--learn:#8fa8ff;--unk:#8f9bb0;--tape:#0f1a2e}}
:root.dark{--bg:#0f1a2e;--card:#15233c;--ink:#e8edf5;--mut:#9aa7bd;--line:#26365270;--ok:#3ecf8e;--late:#f0b429;--down:#ff5c6c;--learn:#8fa8ff;--unk:#8f9bb0;--tape:#0f1a2e}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 "Avenir Next","Segoe UI","Helvetica Neue",system-ui,sans-serif;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
a{color:inherit}
a:focus-visible{outline:2px solid var(--learn);outline-offset:3px;border-radius:3px}
.wrap{max-width:1180px;margin:0 auto;padding:28px 28px 56px}
.top{display:flex;justify-content:space-between;align-items:baseline;gap:16px;color:var(--mut);font-size:13.5px}
.brand{font-weight:700;color:var(--ink);letter-spacing:-.01em;font-size:16px}
.brand i{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:8px;background:var(--hl)}
h1{font:600 clamp(30px,4.4vw,50px)/1.08 "Iowan Old Style","Palatino Linotype",Palatino,"Book Antiqua",Georgia,serif;letter-spacing:-.015em;margin:38px 0 10px;max-width:18em}
.hero{--hl:var(--ok)}.hero.late{--hl:var(--late)}.hero.down{--hl:var(--down)}.hero.learning{--hl:var(--learn)}
h1::after{content:"";display:block;width:64px;height:5px;border-radius:3px;background:var(--hl);margin-top:18px}
.sub{color:var(--mut);font-size:16px;margin:0 0 28px;max-width:70ch}
.notice{margin:-12px 0 28px;padding:10px 14px;border:1px dashed var(--mut);border-radius:8px;font-size:14px;max-width:70ch}
ul{list-style:none;margin:0;padding:0}
.list{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden}
.wf{display:grid;grid-template-columns:minmax(250px,1.15fr) minmax(220px,1.5fr) 132px 148px;gap:22px;align-items:center;padding:14px 22px;border-top:1px solid var(--line);position:relative}
.wf:first-child{border-top:0}
.wf::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--c)}
.wf.ok{--c:var(--ok)}.wf.late{--c:var(--late)}.wf.down{--c:var(--down)}.wf.learning{--c:var(--learn)}.wf.unknown{--c:var(--unk)}
.wf.ok::before{background:transparent}
.state{display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:650;color:var(--c)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--c)}
.wf.down .dot{box-shadow:0 0 0 4px color-mix(in srgb,var(--down) 22%,transparent)}
.name{display:block;font-size:16.5px;font-weight:650;letter-spacing:-.005em;text-decoration:none;margin-top:3px;overflow-wrap:anywhere}
.name:hover{text-decoration:underline}
.cad{display:block;color:var(--mut);font-size:13px;margin-top:1px}
.why{margin:7px 0 0;font-size:13px;color:var(--ink);max-width:46ch}
.wf.down .why{color:var(--down)}
.tape{position:relative;height:30px;background:var(--tape);border-radius:6px;overflow:hidden}
.tape.empty{display:flex;align-items:center;justify-content:center;color:var(--mut);font-size:12.5px}
.t{position:absolute;top:6px;bottom:6px;width:3px;margin-left:-1.5px;border-radius:2px;background:var(--ok)}
.t.err{background:var(--down)}.t.other{background:var(--unk)}
.t.zero{background:transparent;border:1.5px solid var(--late)}
.t.next{background:transparent;border:1.5px dashed var(--mut);opacity:.75}
.gap{position:absolute;top:0;bottom:0;background:repeating-linear-gradient(135deg,color-mix(in srgb,var(--g) 26%,transparent) 0 5px,color-mix(in srgb,var(--g) 9%,transparent) 5px 10px)}
.gap.bad{--g:var(--down)}.gap.warn{--g:var(--late)}
.now{position:absolute;top:0;bottom:0;width:1.5px;background:var(--ink);opacity:.55}
.tapecap{display:flex;justify-content:space-between;color:var(--mut);font-size:11.5px;margin-top:4px;padding-right:10%}
.when .lab{display:block;color:var(--mut);font-size:12px}
.when b{display:block;font-weight:650;font-size:15px}
.when b.over{color:var(--down)}.when b.warn{color:var(--late)}
.when small{display:block;color:var(--mut);font-size:12.5px}
.act{display:inline-block;margin-top:5px;font-size:12.5px;font-weight:650;color:var(--c,var(--ink));text-decoration:underline;text-underline-offset:3px}
.act:hover{text-decoration-thickness:2px}
.hint{color:var(--mut);font-size:14px;margin:0 0 14px;max-width:78ch}
.mini{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden}
.mini li{display:grid;grid-template-columns:minmax(250px,1.3fr) minmax(160px,1fr) minmax(170px,auto);gap:4px 22px;align-items:baseline;padding:11px 22px;border-top:1px solid var(--line);position:relative}
.mini li:first-child{border-top:0}
.mini li::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--unk)}
.mini .name{font-size:15px;margin:0}
.mini .cad{margin:0}
.mini .last{color:var(--mut);font-size:13px;text-align:right}
.mini .why{grid-column:1/-1;margin:0}
h2{font:600 22px/1.2 "Iowan Old Style","Palatino Linotype",Palatino,Georgia,serif;margin:44px 0 12px}
.log li{display:grid;grid-template-columns:150px 1fr;gap:18px;padding:11px 0;border-top:1px solid var(--line);font-size:14px}
.log time{color:var(--mut)}
.log b{font-weight:650}.log .alert b{color:var(--down)}.log .recovery b{color:var(--ok)}
.log p{margin:2px 0 0;color:var(--mut)}
.none{color:var(--mut);font-size:14px}
footer{margin-top:44px;color:var(--mut);font-size:12.5px;max-width:86ch}
@media (max-width:860px){.wrap{padding:20px 16px 40px}.wf{grid-template-columns:1fr 1fr;gap:12px 16px;padding:16px}.who,.runs{grid-column:1/-1}.log li{grid-template-columns:1fr;gap:2px}.top{flex-direction:column;gap:2px}.mini li{grid-template-columns:1fr;padding:12px 16px}.mini .last{text-align:left}}
`;

export function renderPage(s: Snapshot, theme: 'auto' | 'light' | 'dark' = 'auto'): string {
  const now = s.generatedAt;
  const head = headline(s);
  const host = s.n8n.url.replace(/^https?:\/\//, '');
  const checked = s.lastTickAt ? `checked ${ago(s.lastTickAt, now)}, every ${humanDuration(s.pollSeconds * 1000)}` : 'first check running';
  const color = { ok: '#1f9d6b', late: '#c97f00', down: '#d7263d', learning: '#5b7bd5' }[head.cls] ?? '#8a93a3';
  const favicon = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="${color}"/></svg>`)}`;
  const watched = s.workflows.filter((w) => w.state !== 'unknown');
  const rows = watched.map((w) => row(w, now, s.timezone)).join('\n');
  const unchecked = uncheckedBlock(
    s.workflows.filter((w) => w.state === 'unknown'),
    now,
    s.timezone,
  );
  const events =
    s.events.length === 0
      ? '<p class="none">Nothing has changed since the watchdog started. Alerts and recoveries are listed here.</p>'
      : `<ul class="log">${s.events
          .map((e) => `<li class="${e.kind}">${at(Date.parse(e.at), now, s.timezone, 'full')}<div><b>${h(e.title)}</b><p>${h(e.message)}</p></div></li>`)
          .join('')}</ul>`;
  const sends = s.channels.length > 0 ? `Alerts go to ${s.channels.join(', ')}.` : 'No alert channel is set, so alerts only show on this page and in the log.';

  return `<!doctype html>
<html lang="en"${theme === 'auto' ? '' : ` class="${theme}"`}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${h(head.title)} gonequiet</title>
<link rel="icon" href="${favicon}">
<style>${CSS}</style>
</head>
<body>
<div class="wrap" id="app">
  <div class="hero ${head.cls}">
    <div class="top"><span class="brand"><i></i>gonequiet</span><span>${h(host)}, ${h(checked)}, times in <span id="tz">${h(s.timezone)}</span></span></div>
    <h1>${h(head.title)}</h1>
    <p class="sub">${h(head.sub)}</p>${s.notice ? `\n    <p class="notice">${h(s.notice)}</p>` : ''}
  </div>
  ${watched.length > 0 ? `<ul class="list">${rows}</ul>` : ''}
  ${unchecked}
  <h2>What changed lately</h2>
  ${events}
  <footer>gonequiet ${h(s.version)} reads this n8n through its public API and never writes to it. ${h(sends)} An unofficial community project, not affiliated with n8n.</footer>
</div>
<script>
function localTimes(){try{const tz=Intl.DateTimeFormat().resolvedOptions().timeZone;const day=d=>d.toLocaleDateString('en-CA');const today=day(new Date());for(const t of document.querySelectorAll('time[data-local]')){const d=new Date(t.getAttribute('datetime'));if(isNaN(d))continue;const hm=d.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',hour12:false});t.textContent=t.dataset.local==='full'?day(d)+' '+hm:day(d)===today?hm:d.toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short'}).replace(',','')+' '+hm}const z=document.getElementById('tz');if(z&&tz)z.textContent=tz+' (your time)'}catch{}}
localTimes();
setInterval(async()=>{try{const r=await fetch(location.href,{cache:'no-store'});if(!r.ok)return;const d=new DOMParser().parseFromString(await r.text(),'text/html');const a=d.getElementById('app');if(a){document.getElementById('app').innerHTML=a.innerHTML;localTimes();document.title=d.title;const i=d.querySelector('link[rel=icon]');if(i)document.querySelector('link[rel=icon]').href=i.href}}catch{}},10000);
</script>
</body>
</html>`;
}
