import { db, doc, onSnapshot } from '../fb.js';
import { el } from '../common.js';
import { answerBox } from '../ui.js';

export default function physical(ctx) {
  const { n, S } = ctx;
  ctx.mount.append(
    el('div', { class: 'notice' },
      el('p', {}, el('span', { class: 'stamp big', text: `Box #${n}` })),
      el('p', { class: 'head', text: `Physical mission — open box #${n}.` }),
      el('p', { class: 'muted', text: 'Complete the mission inside the box. It will give you a code-piece letter.' })),
    answerBox(ctx, {
      label: `Code-piece letter from box #${n}:`,
      button: 'Confirm',
      maxlength: 12,
      denied: `That doesn't match. Check box #${n} again, Agent.`,
    }),
  );
  if (n === 12) vault(ctx);
}

function vault(ctx) {
  const { S } = ctx;
  const box = el('section', { class: 'vault' });
  ctx.mount.append(box);
  const meetup = (S.sched && S.sched.meetup) || 'the appointed day';

  if (!S.h) {
    box.append(el('h2', { text: 'THE VAULT' }), el('p', { class: 'muted', text: 'Preview: open this page from a household (dashboard → Preview) to see the final message.' }));
    return;
  }

  let shown = false;
  async function update(solved) {
    if (shown) return;
    const need = Array.from({ length: 11 }, (_, i) => String(i + 1));
    const done = need.filter((k) => k in solved).length;
    if (done < 11) {
      box.replaceChildren(
        el('h2', { text: 'THE VAULT' }),
        el('p', {}, el('span', { class: 'stamp', text: 'Sealed' })),
        el('p', { text: `${done} of 11 missions complete. Solve Days 1–11 to open the vault.` }));
      return;
    }
    // The final word comes from the household's photo strips, so it is never shown here.
    shown = true;
    box.replaceChildren(
      el('h2', { text: 'THE VAULT IS OPEN' }),
      el('p', { class: 'head', text: `Three households. Three photos. Three words. One password. Bring your photo and your word to HQ on ${meetup} — the Masterminds are holding the gifts.` }),
      el('p', {}, el('span', { class: 'stamp big thump', text: 'Mastermind' })));
  }

  onSnapshot(doc(db, 'progress', S.h), (snap) => update((snap.exists() && snap.data().solved) || {}), () => {});
}
