// Buddy speaks English and Swahili. This tells them apart well enough to pick
// a voice for reading a reply out (the server does the same for what it hears).

const SW = new Set(
  `na ya wa la za cha vya kwa ni si katika kwenye hii huu hiyo huyo hayo hao hizi hapa pale huko sasa leo jana
kesho bado pia tu sana kama lakini au kwamba mimi wewe yeye sisi ninyi wao nini gani wapi lini vipi ndiyo ndio
hapana asante tafadhali habari sawa nzuri mzuri vizuri kuna hakuna nataka nina una ana tuna wana rafiki
nyumbani kazi saa siku wiki mwezi mwaka mtu watu kitu vitu mahali wakati karibu pole poa`.split(/\s+/),
);
const EN = new Set(
  `the a an and or but is are was were be been am to of in on at for with from by that this these those it its
you your i me my we our us they them their he him his she her not no yes do does did have has had what when
where who how why which can could will would should please thanks hello there here just about`.split(/\s+/),
);

export function guessLang(text: string): 'en' | 'sw' | null {
  const words = text.toLowerCase().match(/[a-z']+/g);
  if (!words) return null;
  let en = 0;
  let sw = 0;
  for (const w of words) {
    if (EN.has(w)) en++;
    if (SW.has(w)) sw++;
  }
  const longer = words.filter((w) => w.length > 2);
  if (longer.length >= 2) {
    // Swahili words nearly all end in a vowel.
    const vowels = longer.filter((w) => /[aeiou]$/.test(w)).length / longer.length;
    if (vowels >= 0.85) sw += 1.5;
    else if (vowels <= 0.5) en += 1.5;
  }
  if (en === sw) return null;
  return en > sw ? 'en' : 'sw';
}
