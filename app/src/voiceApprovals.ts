import { useEffect, useRef, useState } from 'react';

import type { ApprovalCard } from './protocol';
import type { useBuddy } from './useBuddy';
import type { useTalk } from './useTalk';

type Buddy = ReturnType<typeof useBuddy>;
type Talk = ReturnType<typeof useTalk>;

const SMALL: Record<string, number> = {
  zero: 0, oh: 0, o: 0, one: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4, five: 5, six: 6, seven: 7,
  eight: 8, ate: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  // Kiswahili
  sifuri: 0, moja: 1, mbili: 2, tatu: 3, nne: 4, tano: 5, sita: 6, saba: 7, nane: 8, tisa: 9, kumi: 10,
};
const TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  ishirini: 20, thelathini: 30, arobaini: 40, hamsini: 50, sitini: 60, sabini: 70, themanini: 80, tisini: 90,
};
const HUNDRED = /^hundred$/;

/** "Approve forty-seven", "approve four seven", "approve 47", "kubali arobaini na saba",
 * "kubali nne saba" → the digits said: "47". */
export function spokenDigits(text: string): string {
  const words = text.toLowerCase().replace(/[-,.!?]/g, ' ').split(/\s+/).filter(Boolean);
  let out = '';
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^\d+$/.test(w)) out += w;
    else if (w in TENS) {
      if (words[i + 1] === 'na' && words[i + 2] in SMALL) i++; // "arobaini na saba"
      const next = words[i + 1];
      if (next && next in SMALL && SMALL[next] < 10 && SMALL[next] > 0) {
        out += String(TENS[w] + SMALL[next]);
        i++;
      } else out += String(TENS[w]);
    } else if (w in SMALL && !['to', 'too', 'for', 'o', 'ate'].includes(w)) {
      // "one hundred and twelve": hundred-style numbers
      if (HUNDRED.test(words[i + 1] ?? '')) {
        let n = SMALL[w] * 100;
        let j = i + 2;
        if (words[j] === 'and') j++;
        if (words[j] in TENS) {
          n += TENS[words[j]];
          if (words[j + 1] in SMALL && SMALL[words[j + 1]] < 10) n += SMALL[words[++j]];
        } else if (words[j] in SMALL) n += SMALL[words[j]];
        else j--;
        out += String(n);
        i = j;
      } else out += String(SMALL[w]);
    } else if (w in SMALL && out) {
      // "to"/"for"/"ate" right after a number are probably misheard digits
      out += String(SMALL[w]);
    }
  }
  return out;
}

const DENY =
  /\b(deny|denied|decline|reject|no|nope|cancel|stop|don'?t|do not|never ?mind|kataa|nakataa|hapana|usifanye|sitaki|ghairi|acha)\b/i;
const APPROVE =
  /\b(approve[ds]?|approval|yes|yeah|yep|confirm(ed)?|go ahead|do it|run it|accept(ed)?|okay|ok|kubali|nakubali|idhinisha|ndiyo|ndio|sawa|endelea|fanya)\b/i;

export type Answer = 'approve' | 'deny' | 'no_code' | 'wrong_code' | null;

/** Saying no never needs a code. Saying yes always does, so that nothing but
 * a person who heard this device can approve: not the TV, not Buddy's own
 * voice coming back through the mic. */
export function readAnswer(text: string, code: string): Answer {
  if (!text.trim()) return null;
  if (DENY.test(text)) return 'deny';
  if (!APPROVE.test(text)) return null;
  const said = spokenDigits(text);
  if (!said) return 'no_code';
  // One stray digit is allowed for a misheard "to" or "for"; a string of
  // numbers that happens to contain the code is not.
  return said === code || (said.length <= code.length + 1 && said.includes(code)) ? 'approve' : 'wrong_code';
}

function kind(actionType: string): string {
  if (actionType === 'SHELL') return 'A root shell command';
  if (actionType.startsWith('SCREEN')) return 'Screen control';
  if (actionType.startsWith('DEVICE:')) return 'An action on your ' + actionType.split('@')[1];
  if (actionType.startsWith('MCP:')) return 'A tool from ' + actionType.slice(4).split('_')[0];
  if (actionType.startsWith('EMAIL')) return 'Gmail';
  if (actionType.startsWith('CALENDAR')) return 'Your calendar';
  if (actionType.startsWith('WRITE')) return 'Writing a file';
  return 'An action';
}

export function readOut(card: ApprovalCard, code: string): string {
  const parts = [`${card.risk_level === 'high' ? 'High risk. ' : ''}${kind(card.action_type)}: ${card.summary.replace(/[.!]+$/, '')}.`];
  const payload = card.command_or_payload.trim();
  if (payload.length <= 240 && !payload.includes('\n---')) parts.push(`It's: ${payload}.`);
  else parts.push('The details are on screen.');
  parts.push(`Say "approve ${code.split('').join(' ')}", or "deny".`);
  return parts.join(' ');
}

/** Reads each approval card out and takes a spoken answer, when you're
 * talking to Buddy rather than looking at it. One card at a time. */
export function useVoiceApprovals(buddy: Buddy, talk: Talk, active: boolean) {
  const handled = useRef(new Set<string>());
  const busy = useRef(false);
  const [tick, setTick] = useState(0);
  const cards = useRef(buddy.approvals);
  cards.current = buddy.approvals;

  useEffect(() => {
    buddy.answeringByVoice.current = active;
  }, [active, buddy.answeringByVoice]);

  useEffect(() => {
    if (!active || busy.current) return;
    const card = buddy.approvals.find((c) => !handled.current.has(c.approval_id));
    if (!card) return;
    handled.current.add(card.approval_id);
    busy.current = true;
    const there = () => cards.current.some((c) => c.approval_id === card.approval_id);
    const digits = card.risk_level === 'high' ? 3 : 2;
    const code = String(Math.floor(10 ** (digits - 1) + Math.random() * 9 * 10 ** (digits - 1)));

    (async () => {
      let line = readOut(card, code);
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!there()) return;
        await talk.say(line);
        if (!there()) return;
        const heard = await talk.hear(12_000);
        if (!there()) return;
        const answer = readAnswer(heard, code);
        if (answer === 'deny') {
          await buddy.decide(card.approval_id, false, 'voice');
          await talk.say('Denied.');
          return;
        }
        if (answer === 'approve') {
          await buddy.decide(card.approval_id, true, 'voice');
          await talk.say('Approved.');
          return;
        }
        const spaced = code.split('').join(' ');
        line =
          answer === 'no_code'
            ? `I need the code too. Say "approve ${spaced}".`
            : answer === 'wrong_code'
              ? `That's not the code. It's ${spaced}.`
              : `Sorry, I didn't catch that. Say "approve ${spaced}", or "deny".`;
      }
      if (there()) await talk.say("I'll leave it on screen for you.");
    })().finally(() => {
      busy.current = false;
      setTick((t) => t + 1);
    });
  }, [active, buddy.approvals, tick, talk, buddy]);
}
