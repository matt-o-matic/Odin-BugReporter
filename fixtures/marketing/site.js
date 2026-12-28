// Host behavior with counters, so tests can tell whether the page's own handlers ran.
window.hostCounts = { linkClicks: 0, buttonClicks: 0, windowKeys: 0, documentKeys: 0, windowCaptureKeys: 0, accordion: 0, tabs: 0, submits: 0 };
addEventListener('keydown', () => hostCounts.windowKeys++);
addEventListener('keydown', () => hostCounts.windowCaptureKeys++, true);
document.addEventListener('keydown', () => hostCounts.documentKeys++);
document.addEventListener('click', event => { if (event.target.closest('a[href]')) hostCounts.linkClicks++; });

document.querySelector('#start')?.addEventListener('click', () => {
  hostCounts.buttonClicks++;
  document.querySelector('.cta-result').textContent = 'Your trial is ready.';
});
document.querySelector('.signup')?.addEventListener('submit', event => { event.preventDefault(); hostCounts.submits++; });

// FAQ accordion.
for (const button of document.querySelectorAll('.faq h3 button')) button.addEventListener('click', () => {
  hostCounts.accordion++;
  const open = button.getAttribute('aria-expanded') === 'true';
  button.setAttribute('aria-expanded', String(!open));
  document.getElementById(button.getAttribute('aria-controls')).hidden = open;
});

// Pricing tabs.
for (const tab of document.querySelectorAll('[role=tab]')) tab.addEventListener('click', () => {
  hostCounts.tabs++;
  for (const other of document.querySelectorAll('[role=tab]')) {
    other.setAttribute('aria-selected', String(other === tab));
    document.getElementById(other.getAttribute('aria-controls')).hidden = other !== tab;
  }
});
