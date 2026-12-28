// Synthetic copy of the marketing site's motion script. It splits main headings into word spans and hides
// sections until they scroll into view. While Bug Reporter edits are applied, <html> carries
// data-bugreporter-editing; the script then does neither, and it reveals everything when edit mode starts.
const root = document.documentElement;

function split(el) {
  if (el.dataset.split || [...el.children].some(child => child.tagName !== 'SPAN')) return;
  const words = (el.textContent || '').trim().split(/\s+/);
  el.dataset.split = '1';
  el.setAttribute('aria-label', words.join(' '));
  el.textContent = '';
  words.forEach((word, i) => {
    const outer = document.createElement('span'), inner = document.createElement('span');
    outer.className = 'w'; outer.setAttribute('aria-hidden', 'true');
    inner.className = 'wi'; inner.style.setProperty('--w', String(i)); inner.textContent = word;
    outer.append(inner); el.append(outer);
    if (i < words.length - 1) el.append(' ');
  });
}

function start() {
  if (root.hasAttribute('data-bugreporter-editing')) return;
  root.classList.add('motion');
  document.querySelectorAll('main h1, main h2').forEach(split);
  const io = new IntersectionObserver(entries => { for (const e of entries) if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }, { threshold: 0.01 });
  document.querySelectorAll('.reveal').forEach(el => io.observe(el));
}

document.addEventListener('bugreporter:content-mode', event => {
  window.motionEvents = [...(window.motionEvents || []), event.detail.mode];
  if (event.detail.mode === 'edit' || event.detail.mode === 'preview') root.classList.remove('motion');
});
start();
