// The checks. Each takes { open, check, shot, engine } and reports through
// check(name, passed, evidence). Order matters only inside one function.
import { focused, probe } from './probe.mjs';

const VIEWS = ['Memory', 'Schedules', 'Jobs', 'Handoffs', 'Settings'];
const field = (page) => page.getByTestId('composer-textarea');
// The server asks one question at a time across ALL chats, so every check below
// that raises one also answers it.
const stop = (page) => page.getByRole('button', { name: 'Stop', exact: true });
const card = (page) => page.getByTestId('question-region').getByRole('dialog');
const where = (page) => page.evaluate(focused);

export const chatId = (page) => new URL(page.url()).searchParams.get('session');

export async function newChat(page) {
  const before = chatId(page);
  const phone = await page.getByRole('button', { name: 'Open sidebar' }).isVisible();
  await page.getByRole('button', { name: 'New chat', exact: true }).filter({ visible: true }).first().click();
  if (before === null || !phone) await page.getByText('What can we work on?').waitFor();
}
export async function say(page, text) {
  await field(page).fill(text);
  await field(page).press('Enter');
}
export async function settled(page) {
  await page.waitForTimeout(700);
  await stop(page).waitFor({ state: 'detached' });
  await page.waitForTimeout(300);
}
async function go(page, view) {
  const menu = page.getByRole('button', { name: 'Open sidebar' });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('navigation', { name: 'Views' }).filter({ visible: true }).getByRole('button', { name: view }).click();
  await page.waitForTimeout(500);
}

/** Text at 4.5:1, edges at 3:1, and axe. */
async function measure(ctx, page, scene) {
  await page.mouse.move(0, 0);
  await page.waitForTimeout(250);
  const { text, fields } = await page.evaluate(probe);
  const low = text.filter((t) => t.ratio < 4.5);
  const faint = fields.filter((f) => f.edge < 3);
  ctx.check(`${scene}: text contrast 4.5:1`, text.length > 0 && low.length === 0,
    { samples: text.length, lowest: Math.min(...text.map((t) => t.ratio)), failing: low.slice(0, 6) });
  if (fields.length > 0) ctx.check(`${scene}: field edges 3:1`, faint.length === 0, { lowest: Math.min(...fields.map((f) => f.edge)), failing: faint });
  const violations = await ctx.axe(page);
  ctx.check(`${scene}: axe`, violations.length === 0, violations);
  await ctx.shot(page, scene);
}

/** Every scene, measured and photographed, in one theme. */
export async function scenes(ctx, scheme) {
  const page = await ctx.open({ colorScheme: scheme });
  const at = (name) => `${name} ${scheme}`;
  await measure(ctx, page, at('welcome'));
  await newChat(page);
  await say(page, 'Give me an overview');
  await settled(page);
  await measure(ctx, page, at('chat'));
  await say(page, 'QA:TOOL list the letters');
  await settled(page);
  await say(page, 'QA:FAILTOOL run it');
  await settled(page);
  await measure(ctx, page, at('tools'));
  await page.keyboard.press('ControlOrMeta+k');
  await measure(ctx, page, at('palette'));
  await page.keyboard.press('Escape');
  await say(page, '/model ');
  await page.getByRole('dialog', { name: /model/i }).waitFor();
  await measure(ctx, page, at('model dialog'));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  await newChat(page);
  await say(page, 'QA:FAIL draft the plan');
  await settled(page);
  await measure(ctx, page, at('failed turn'));
  await newChat(page);
  await say(page, 'QA:CHOICE pick a lane');
  await card(page).waitFor();
  await field(page).fill('Queue this next');
  await field(page).press('Enter');
  await measure(ctx, page, at('question'));
  for (const view of VIEWS) {
    await go(page, view);
    if (view === 'Schedules') await page.getByRole('button', { name: '+ New Schedule' }).click();
    if (view === 'Jobs') await page.getByRole('button', { name: 'Draft the migration plan' }).click();
    await measure(ctx, page, at(view.toLowerCase()));
  }
  await go(page, 'Sessions');
  await card(page).getByRole('button', { name: 'Fast lane' }).click();
  await settled(page);
  await page.context().close();
}

/** Every Tab stop on every view: named, visible, ringed, at least 24px. */
export async function tabStops(ctx) {
  const page = await ctx.open();
  await newChat(page);
  await say(page, 'Give me an overview');
  await settled(page);
  for (const view of ['Sessions', ...VIEWS]) {
    if (view !== 'Sessions') await go(page, view);
    await page.evaluate(() => { document.body.tabIndex = -1; document.body.focus(); document.body.removeAttribute('tabindex'); });
    const stops = [];
    for (let i = 0; i < 80; i++) {
      await page.keyboard.press('Tab');
      await page.waitForTimeout(170); // revealed controls fade in
      const now = await where(page);
      if (!now || (i > 0 && now.name === stops[0]?.name && now.tag === stops[0]?.tag)) break;
      stops.push(now);
    }
    const bad = stops.filter((s) => !s.name || !s.visible || !s.ring);
    const small = stops.filter((s) => Math.min(...s.size) < 24 && s.tag !== 'a');
    ctx.check(`${view}: Tab stops are named, visible and ringed`, // Safari leaves buttons out of the Tab order unless the user turns them on.
      stops.length > (ctx.engine === 'webkit' ? 0 : 3) && bad.length === 0, { stops: stops.length, bad });
    ctx.check(`${view}: controls are at least 24px`, small.length === 0, small.map((s) => `${s.name} ${s.size.join('x')}`));
  }
  await page.context().close();
}

/** Send, be asked, answer, all from the keyboard. */
export async function keyboardChat(ctx) {
  const page = await ctx.open();
  await newChat(page);
  ctx.check('new chat: focus lands in the message field', (await where(page))?.id === 'composer-textarea', await where(page));
  await page.keyboard.type('Give me an overview');
  await page.keyboard.press('Enter');
  await page.keyboard.type('still typing');
  await settled(page);
  ctx.check('send: focus and later keystrokes stay in the field',
    (await where(page))?.id === 'composer-textarea' && await field(page).inputValue() === 'still typing', { value: await field(page).inputValue() });
  await field(page).fill('');

  await page.keyboard.type('QA:CONFIRM deploy');
  await page.keyboard.press('Enter');
  await card(page).waitFor();
  await page.waitForTimeout(400);
  ctx.check('question: does not steal focus', (await where(page))?.id === 'composer-textarea', await where(page));
  let presses = 0;
  for (; presses < 4; presses++) {
    await page.keyboard.press('Shift+Tab');
    if ((await where(page))?.name === 'Yes') break;
  }
  // Safari leaves buttons out of the Tab order unless the user turns them on,
  // but the card itself is a stop there, and Y or N answers from it.
  const onYes = (await where(page))?.name === 'Yes';
  if (!onYes) await card(page).focus();
  ctx.check('question: reached by Shift+Tab', onYes || ctx.engine === 'webkit', { presses: presses + 1, onYes });
  await page.keyboard.press(onYes ? 'Enter' : 'y');
  await settled(page);
  ctx.check('question: answered from the keyboard', await page.getByText('Answer received').first().isVisible());
  ctx.check('question: focus returns to the message field', (await where(page))?.id === 'composer-textarea', await where(page));
  await page.context().close();
}

/** Modal surfaces: focus goes in, stays in, comes back; Escape closes. */
export async function modals(ctx) {
  const page = await ctx.open();
  await newChat(page);
  const trap = async (name, opener) => {
    const first = await where(page);
    let held = first?.inDialog === true;
    for (let i = 0; i < 18; i++) { await page.keyboard.press(i % 5 === 4 ? 'Shift+Tab' : 'Tab'); held &&= (await where(page))?.inDialog === true; }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(600);
    const back = await where(page);
    const open = await page.getByRole('dialog').filter({ visible: true }).count();
    ctx.check(`${name}: focus enters, stays, and returns on Escape`, held && open === 0 && opener(back), { first: first?.name, held, open, back: back?.name });
  };
  await field(page).focus();
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(300);
  await trap('command palette', (f) => f?.id === 'composer-textarea');
  await say(page, '/model ');
  await page.getByRole('dialog', { name: /model/i }).waitFor();
  await page.waitForTimeout(300);
  await trap('model dialog', (f) => f?.id === 'composer-textarea');
  await go(page, 'Schedules');
  const history = page.getByRole('button', { name: 'Run history for Nightly triage' });
  await history.focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  await trap('schedule history', (f) => f?.name === 'Run history for Nightly triage');
  const toggle = page.getByRole('switch', { name: 'Weekly reflection schedule' });
  const was = await toggle.getAttribute('aria-checked');
  await toggle.focus();
  await page.keyboard.press('Space');
  await page.waitForTimeout(500);
  ctx.check('schedule switch: named, and Space changes its state', await toggle.getAttribute('aria-checked') !== was && (await where(page))?.role === 'switch', { was });
  await page.keyboard.press('Space');
  await page.context().close();

  const phone = await ctx.open({ viewport: { width: 390, height: 844 }, hasTouch: true });
  await newChat(phone);
  const menu = phone.getByRole('button', { name: 'Open sidebar' });
  await menu.focus();
  await phone.keyboard.press('Enter');
  await phone.waitForTimeout(400);
  await ctx.shot(phone, 'phone menu');
  const inside = (await where(phone))?.inDialog === true;
  await phone.keyboard.press('Escape');
  await phone.waitForTimeout(400);
  ctx.check('phone menu: takes focus, closes on Escape, gives it back', inside && (await where(phone))?.name === 'Open sidebar', { inside, back: (await where(phone))?.name });
  await phone.context().close();
}

/** Zoom, text size, spacing, reduced motion, system contrast. */
export async function display(ctx) {
  const inView = (page, locator) => locator.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight + 1 && box.right <= innerWidth + 1;
  });
  const sideways = (page) => page.evaluate(() => document.scrollingElement.scrollWidth > innerWidth + 1);
  for (const [zoom, viewport] of [['200%', { width: 720, height: 450 }], ['400%', { width: 320, height: 256 }]]) {
    const page = await ctx.open({ viewport });
    await newChat(page);
    await say(page, 'QA:CONFIRM deploy');
    await card(page).waitFor();
    for (const text of ['one', 'two', 'three']) await say(page, `Queued ${text}`);
    await page.waitForTimeout(300);
    const state = { field: await inView(page, field(page)), stop: await inView(page, stop(page)), sideways: await sideways(page) };
    await ctx.shot(page, `zoom ${zoom} question`);
    for (const name of ['No', 'Yes', 'Dismiss approval']) {
      const button = card(page).getByRole('button', { name });
      await button.focus();
      state[name] = await inView(page, button);
    }
    ctx.check(`${zoom} zoom: message field, Stop and every answer can be reached`, state.field && state.stop && !state.sideways && state.No && state.Yes && state['Dismiss approval'], state);
    await ctx.shot(page, `zoom ${zoom} question answer`);
    await card(page).getByRole('button', { name: 'Yes' }).click();
    await settled(page);
    for (const view of VIEWS) {
      await go(page, view);
      ctx.check(`${zoom} zoom: ${view} does not scroll sideways`, !(await sideways(page)));
    }
    await page.context().close();
  }

  const page = await ctx.open();
  await newChat(page);
  await say(page, 'QA:CONFIRM deploy');
  await card(page).waitFor();
  const growth = await page.evaluate(() => {
    const sizes = () => [...document.querySelectorAll('button,p,span,h1,h2,h3,textarea,select,kbd')].filter((e) => e.checkVisibility()).map((e) => [e, parseFloat(getComputedStyle(e).fontSize)]);
    const before = new Map(sizes());
    document.documentElement.style.fontSize = '200%';
    return sizes().filter(([e, px]) => before.has(e) && px < before.get(e) * 1.95).map(([e]) => e.textContent.slice(0, 30));
  });
  await page.waitForTimeout(300);
  const room = await field(page).evaluate((el) => el.clientWidth / parseFloat(getComputedStyle(el).fontSize));
  ctx.check('200% text size: the message field keeps room for a few words', room >= 12, { em: room });
  ctx.check('200% text size: all text grows, controls stay in view', growth.length === 0 && await inView(page, field(page)) && await inView(page, stop(page)), { stuck: growth.slice(0, 5) });
  await ctx.shot(page, 'text 200%');
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '';
    for (const e of document.querySelectorAll('body *')) for (const [k, v] of [['line-height', '1.5'], ['letter-spacing', '.12em'], ['word-spacing', '.16em']]) e.style.setProperty(k, v, 'important');
  });
  await page.waitForTimeout(300);
  await ctx.shot(page, 'text spacing');
  ctx.check('WCAG text spacing: controls stay in view', await inView(page, field(page)) && await inView(page, stop(page)) && !(await sideways(page)));
  await card(page).getByRole('button', { name: 'Yes' }).click();
  await page.context().close();

  const calm = await ctx.open({ reducedMotion: 'reduce' });
  await newChat(calm);
  await say(calm, 'QA:SLOW go');
  await stop(calm).waitFor();
  const moving = new Set();
  for (let i = 0; i < 10; i++) {
    for (const name of await calm.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').map((a) => a.animationName ?? a.transitionProperty))) moving.add(name);
    await calm.waitForTimeout(80);
  }
  ctx.check('reduced motion: nothing moves while the agent works', moving.size === 0, [...moving]);
  await calm.context().close();

  for (const colorScheme of ['dark', 'light']) {
    const more = await ctx.open({ colorScheme, contrast: 'more' });
    await go(more, 'Schedules');
    const { text, fields } = await more.evaluate(probe);
    ctx.check(`increased contrast ${colorScheme}: text 4.5:1, field edges 3:1`, text.every((t) => t.ratio >= 4.5) && fields.every((f) => f.edge >= 3), { text: Math.min(...text.map((t) => t.ratio)), fields });
    await ctx.shot(more, `increased contrast ${colorScheme}`);
    await more.context().close();
    if (ctx.engine === 'webkit') continue; // Safari has no forced-colours mode
    const forced = await ctx.open({ colorScheme, forcedColors: 'active' });
    await go(forced, 'Schedules');
    const looks = await forced.getByRole('switch').evaluateAll((all) => all.slice(0, 2).map((e) => { const s = getComputedStyle(e); return [s.backgroundColor, s.borderTopWidth, getComputedStyle(e.firstElementChild).backgroundColor].join(); }));
    ctx.check(`forced colours ${colorScheme}: on and off switches look different`, looks[0] !== looks[1], looks);
    await ctx.shot(forced, `forced colours ${colorScheme}`);
    await forced.context().close();
  }
}
