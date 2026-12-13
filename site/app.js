// CoLoop landing page: copy buttons, the FAQ fallback and the sample board.
// A classic script on purpose, so the folder also works when opened from disk.
(() => {
  'use strict';

  /* Copy buttons */
  const timers = new WeakMap();

  // Last resort for pages without the Clipboard API (insecure origins, old browsers).
  function legacyCopy(text) {
    const active = document.activeElement;
    const area = document.createElement('textarea');
    area.value = text;
    area.readOnly = true;
    area.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0';
    document.body.append(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    area.remove();
    active?.focus({ preventScroll: true });
    return ok;
  }

  function report(button, ok) {
    const tip = button.parentElement.querySelector('.tip');
    clearTimeout(timers.get(button));
    delete button.dataset.copied;
    delete button.dataset.failed;
    tip.textContent = '';
    button.dataset[ok ? 'copied' : 'failed'] = '';
    requestAnimationFrame(() => { tip.textContent = ok ? 'Copied' : 'Press Ctrl+C or Cmd+C to copy'; });
    timers.set(button, setTimeout(() => {
      delete button.dataset.copied;
      delete button.dataset.failed;
      tip.textContent = '';
    }, ok ? 2000 : 5000));
  }

  async function copy(button, target) {
    const text = target.innerText.trim();
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = legacyCopy(text);
    }
    // Leave the text selected so it can still be copied by hand.
    if (!ok) window.getSelection().selectAllChildren(target);
    report(button, ok);
  }

  if ('CommandEvent' in window) {
    // "command" events do not bubble, so listen in the capture phase.
    document.addEventListener('command', event => {
      if (event.command === '--copy') copy(event.source, event.target);
    }, true);
  } else {
    document.addEventListener('click', event => {
      const button = event.target.closest('button[command="--copy"]');
      if (button) copy(button, document.getElementById(button.getAttribute('commandfor')));
    });
  }

  /* Exclusive accordion where <details name> is not supported */
  if (!('name' in HTMLDetailsElement.prototype)) {
    document.addEventListener('toggle', event => {
      const opened = event.target;
      if (!opened.open || !opened.getAttribute('name')) return;
      for (const other of document.querySelectorAll(`details[name="${opened.getAttribute('name')}"]`)) {
        if (other !== opened) other.open = false;
      }
    }, true);
  }

  /* Sample board */
  const demo = document.querySelector('.demo');
  if (!demo) return;

  const board = demo.querySelector('.board');
  const scroller = demo.querySelector('.board-scroll');
  const feed = demo.querySelector('.feed');
  const needs = demo.querySelector('.needs');
  const answer = demo.querySelector('.needs-answer');
  const status = demo.querySelector('#demo-status');
  const controls = demo.querySelector('.demo-controls');
  const playButton = controls.querySelector('[data-act="play"]');
  const replayButton = controls.querySelector('[data-act="replay"]');
  const still = window.matchMedia('(prefers-reduced-motion: reduce)');
  const start = { board: board.innerHTML, feed: feed.innerHTML };

  const agents = {
    claude: { name: 'Claude Code', icon: 'icons/claudecode.svg' },
    codex: { name: 'Codex', icon: 'icons/codex.svg' },
    cursor: { name: 'Cursor', icon: 'icons/cursor.svg' },
  };
  const columnFor = { todo: 'todo', doing: 'doing', review: 'done', done: 'done', blocked: 'blocked' };

  let queue = [];
  let timer = 0;
  let paused = false;
  let inView = false;
  let instant = false; // true while jumping straight to the end state

  const task = id => board.querySelector(`[data-task="${id}"]`);
  const icon = key => `<img src="${agents[key].icon}" alt="" width="14" height="14">`;
  const say = message => { if (!instant) status.textContent = message; };

  function log(who, text) {
    const mark = who === 'you' ? '<span class="you" aria-hidden="true"></span>' : icon(who);
    const name = who === 'you' ? 'You' : agents[who].name;
    feed.insertAdjacentHTML('afterbegin', `<li>${mark}<span>${name} ${text}</span></li>`);
    while (feed.children.length > 3) feed.lastElementChild.remove();
  }

  // Keep the column that just changed visible when the board scrolls sideways.
  function follow(card) {
    if (instant || scroller.scrollWidth <= scroller.clientWidth) return;
    const column = card.closest('.col');
    const left = scroller.scrollLeft + column.getBoundingClientRect().left - scroller.getBoundingClientRect().left - 12;
    scroller.scrollTo({ left, behavior: still.matches ? 'auto' : 'smooth' });
  }

  // Move a card and slide every card from its old spot to the new one.
  function move(card, column, atTop) {
    const cards = [...board.querySelectorAll('.task')];
    const before = cards.map(item => item.getBoundingClientRect());
    const list = board.querySelector(`[data-col="${column}"] .list`);
    if (atTop) list.prepend(card);
    else list.append(card);
    for (const col of board.querySelectorAll('.col')) {
      col.querySelector('.n').textContent = col.querySelector('.list').children.length;
    }
    if (still.matches || instant) return;
    cards.forEach((item, i) => {
      const now = item.getBoundingClientRect();
      const x = before[i].left - now.left;
      const y = before[i].top - now.top;
      if (x || y) {
        item.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }],
          { duration: 450, easing: 'cubic-bezier(.2, .7, .2, 1)' });
      }
    });
  }

  function set(id, state, { agent, percent, summary, note } = {}) {
    const card = task(id);
    const extra = card.querySelector('.extra');
    card.dataset.state = state;
    if (agent) card.querySelector('.by').innerHTML = icon(agent) + agents[agent].name;

    if (state === 'doing') {
      if (!extra.querySelector('.pbar')) {
        extra.innerHTML = `${note ? `<p class="flagged">${note}</p>` : ''}<div class="pbar"><span class="track" aria-hidden="true"><span class="fill"></span></span><span class="pct"></span></div>`;
        extra.querySelector('.fill').style.setProperty('--p', 0);
        void extra.offsetWidth; // so the first fill animates from zero
      }
      extra.querySelector('.fill').style.setProperty('--p', percent / 100);
      extra.querySelector('.pct').textContent = `${percent}%`;
    } else if (state === 'review') {
      extra.innerHTML = `<div class="review"><p class="sum">${summary}</p><div class="acts"><button type="button" class="act approve" data-act="approve">Approve</button><button type="button" class="act" data-act="back">Back</button></div></div>`;
    } else if (state === 'blocked') {
      extra.innerHTML = '<p class="wait">Waiting on your answer</p>';
    } else {
      extra.innerHTML = '<p class="ok">Approved by you</p>';
    }

    const column = columnFor[state];
    if (card.closest('.col').dataset.col !== column) {
      move(card, column, state === 'review');
      // A blocked card is already shown in "Needs you", so leave Approve in view.
      if (state !== 'blocked') follow(card);
    }
    return card;
  }

  function review(summary) {
    set('fav', 'review', { summary });
    log('claude', 'finished Save favourite recipes');
    say('Claude Code finished Save favourite recipes. Approve it or send it back.');
  }

  const story = () => [
    [1200, () => { set('fav', 'doing', { agent: 'claude', percent: 15 }); log('claude', 'claimed Save favourite recipes'); }],
    [900, () => { set('fav', 'doing', { percent: 45 }); }],
    [900, () => { set('fav', 'doing', { percent: 75 }); set('search', 'doing', { percent: 60 }); }],
    [900, () => { set('fav', 'doing', { percent: 100 }); }],
    [900, () => review('Heart button and saved list added.')],
    [1600, () => {
      needs.dataset.state = 'ask';
      set('signin', 'blocked', { agent: 'codex' });
      log('codex', 'asked you about Add sign-in');
      say('Codex needs you: should sign-in use email links or passwords?');
    }],
  ];

  function syncControls() {
    const idle = !queue.length;
    playButton.hidden = still.matches;
    playButton.textContent = paused && !idle ? 'Play' : 'Pause';
    playButton.setAttribute('aria-disabled', String(idle));
    replayButton.textContent = still.matches ? 'Reset' : 'Replay';
  }

  // Plays the next queued step, only while the board is on screen and not paused.
  function run() {
    clearTimeout(timer);
    syncControls();
    if (paused || !inView || document.hidden || !queue.length) return;
    timer = setTimeout(() => {
      queue.shift()[1]();
      run();
    }, queue[0][0]);
  }

  function reset() {
    clearTimeout(timer);
    board.innerHTML = start.board;
    feed.innerHTML = start.feed;
    needs.dataset.state = 'idle';
    status.textContent = '';
    scroller.scrollLeft = 0;
    paused = false;
    queue = story();
    // Reduced motion: nothing plays by itself. Show the end of the story, ready to click.
    if (still.matches) {
      instant = true;
      for (const [, step] of queue) step();
      queue = [];
      instant = false;
      follow(task('fav'));
    }
    run();
  }

  function answerQuestion(choice) {
    answer.textContent = choice;
    needs.dataset.state = 'answered';
    set('signin', 'doing', { agent: 'codex', percent: 30 });
    log('you', `answered: ${choice}`);
    log('codex', 'picked up Add sign-in again');
    say(`You answered ${choice}. Codex is building Add sign-in.`);
    needs.querySelector('[data-view="answered"]').focus({ preventScroll: true });
  }

  function approve() {
    const card = set('fav', 'done');
    log('you', 'approved Save favourite recipes');
    say('Approved. Save favourite recipes is done.');
    card.focus({ preventScroll: true });
  }

  function sendBack() {
    const card = set('fav', 'doing', { percent: 60, note: 'Sent back by you' });
    log('you', 'sent back Save favourite recipes');
    say('Sent back. Claude Code is working on Save favourite recipes again.');
    card.focus({ preventScroll: true });
    if (!still.matches) {
      queue.push(
        [1200, () => { set('fav', 'doing', { percent: 90 }); }],
        [1200, () => review('Fixed. Please look again.')],
      );
      run();
    }
  }

  demo.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.answer) answerQuestion(button.dataset.answer);
    else if (button.dataset.act === 'approve') approve();
    else if (button.dataset.act === 'back') sendBack();
    else if (button === replayButton) reset();
    else if (button === playButton && queue.length) { paused = !paused; run(); }
  });

  controls.hidden = false;
  still.addEventListener('change', reset);
  document.addEventListener('visibilitychange', run);
  reset();

  new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting;
    run();
  }, { threshold: 0.25 }).observe(demo.querySelector('.demo-frame'));
})();
