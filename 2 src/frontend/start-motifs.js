'use strict';

function easterSunday(year) {
  // Gregorian computus (Meeus/Jones/Butcher).
  const a = year % 19;
  const century = Math.floor(year / 100);
  const withinCentury = year % 100;
  const solar = Math.floor(century / 4);
  const lunar = Math.floor((century + 8) / 25);
  const epact = (19 * a + century - solar - Math.floor((century - lunar + 1) / 3) + 15) % 30;
  const weekday = (32 + 2 * (century % 4) + 2 * Math.floor(withinCentury / 4) - epact - withinCentury % 4) % 7;
  const correction = Math.floor((a + 11 * epact + 22 * weekday) / 451);
  const date = epact + weekday - 7 * correction + 114;
  return new Date(year, Math.floor(date / 31) - 1, date % 31 + 1);
}

function automaticStartMotif(today) {
  const month = today.getMonth() + 1;
  const day = today.getDate();
  if (month === 12 && day <= 30) return 'christmas';
  if ((month === 12 && day === 31) || (month === 1 && day <= 6)) return 'new-year';
  if (month === 7 || month === 8) return 'holiday';

  const year = today.getFullYear();
  const easter = easterSunday(year);
  const start = new Date(year, easter.getMonth(), easter.getDate() - 7);
  const end = new Date(year, easter.getMonth(), easter.getDate() + 2);
  return today >= start && today < end ? 'easter' : 'off';
}

function initStartMotif() {
  const choice = document.getElementById('startMotifChoice');
  const panel = document.getElementById('pDetails');
  const img = document.getElementById('startMotifImage');
  const motifs = new Set(['christmas', 'new-year', 'easter', 'holiday']);
  const storageKey = 'serkal_start_motif';
  let saved;
  try { saved = localStorage.getItem(storageKey); } catch {}
  if (saved === 'off' || motifs.has(saved)) choice.value = saved;

  function render() {
    const motif = choice.value === 'auto' ? automaticStartMotif(new Date()) : choice.value;
    if (!motifs.has(motif)) {
      panel.classList.remove('has-start-motif');
      img.removeAttribute('src');
      return;
    }
    const source = 'start-motifs/' + motif + '.webp';
    if (img.getAttribute('src') !== source) img.setAttribute('src', source);
    panel.classList.add('has-start-motif');
  }

  img.addEventListener('error', () => panel.classList.remove('has-start-motif'));
  choice.addEventListener('change', () => {
    try { localStorage.setItem(storageKey, choice.value); } catch {}
    render();
  });
  document.getElementById('btnAppMenu').addEventListener('click', render);
  render();
}

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', initStartMotif);
