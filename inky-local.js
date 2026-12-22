'use strict';
/* Inky's read of a ticket, worked out on the server with no AI service.

   Everything comes from what the board already holds: the mail thread, the
   notes, the ticket's history, the Jira link, similar past tickets (and how
   they were solved) and the reply templates. The text is cleaned, split into
   sentences and scored; facts (team IDs, booking references, PMS and booking
   engine names, Quinta products, links) are pulled out with patterns; and a
   set of plain rules turns status, timing and topic into next steps and the
   questions still to ask. Questions an agent types are answered by searching
   those same sources (BM25) and quoting the best passages, with where they
   came from. Nothing is invented: what is not found is reported as not found.

   Pure functions, no I/O: server.js gathers the material and calls analyze(). */

// ---------------------------------------------------------------- text basics

const STOP = new Set(('a an the and or but if then else of to in on at for from by with without about as is are was were be been being it its this that these those there here i me my we our you your he she they them their his her not no yes do does did done have has had can could would should will shall may might must just also very so than too into over under again more most some any each other such only own same both few how what when where which who whom why all am please thanks thank regards hello hi dear best kind team ' +
  'le la les un une des du de et ou mais si dans sur pour par avec sans au aux est sont etait été être il elle ils elles nous vous je tu on ce cet cette ces qui que quoi dont où ne pas plus moins très bien merci bonjour cordialement madame monsieur svp ' +
  'el los las uno una unos unas del y o pero si en con sin por para es son era fue ser él ella ellos nosotros usted ustedes yo que quien donde no más menos muy bien gracias hola saludos ' +
  'der die das ein eine und oder aber wenn in im auf für mit ohne ist sind war sein er sie wir ihr ich nicht kein mehr sehr gut danke hallo grüße ' +
  'il lo gli una uno e o ma se in con senza per è sono era essere lui lei noi voi io che chi dove non più meno molto bene grazie ciao saluti').split(/\s+/));

function normalizeSpace(s) { return String(s || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim(); }

function htmlToText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
    .replace(/\r/g, '')
    .split('\n').map(normalizeSpace).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// The new part of a reply: everything before the quoted earlier mail and the signature.
const QUOTE_MARKERS = [
  /^\s*(on|le|el|am|il)\s.{4,120}\s(wrote|a écrit|escribió|schrieb|ha scritto)\s*:?\s*$/im,
  /^\s*-{2,}\s*(original message|message d'origine|mensaje original|ursprüngliche nachricht|messaggio originale)/im,
  /^\s*(from|de|von|da)\s*:\s.+$/im,
  /^\s*_{6,}\s*$/m,
  /^\s*>/m
];
const SIGNATURE_MARKERS = [/^\s*(best regards|kind regards|regards|cordialement|bien à vous|bien cordialement|saludos|un saludo|atentamente|mit freundlichen grüßen|viele grüße|cordiali saluti|distinti saluti|sent from my)\b/im, /^\s*--\s*$/m];
function newPartOfMail(text) {
  let out = String(text || '');
  let cut = out.length;
  for (const re of QUOTE_MARKERS) { const m = re.exec(out); if (m && m.index > 20 && m.index < cut) cut = m.index; }
  out = out.slice(0, cut);
  let sig = out.length;
  for (const re of SIGNATURE_MARKERS) { const m = re.exec(out); if (m && m.index > 20 && m.index < sig) sig = m.index; }
  return out.slice(0, sig).trim();
}

function sentences(text) {
  return String(text || '')
    .replace(/\n+/g, '\n')
    .split(/(?<=[.!?])\s+|\n/)
    .map(normalizeSpace)
    .filter(s => s.length >= 12 && s.length <= 500 && /[a-zà-ÿ]{3}/i.test(s));
}

function tokens(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9\-]+/).filter(w => w.length >= 3 && !STOP.has(w) && !/^\d{1,2}$/.test(w));
}

// ---------------------------------------------------------------- language

const LANG_HINTS = {
  fr: ['bonjour', 'merci', 'nous', 'vous', 'est', 'pas', 'avec', 'pour', 'sur', 'les', 'des', 'une', 'cordialement', 'votre'],
  es: ['hola', 'gracias', 'nosotros', 'usted', 'está', 'para', 'con', 'los', 'las', 'una', 'saludos', 'por favor', 'necesitamos'],
  de: ['hallo', 'danke', 'wir', 'sie', 'ist', 'nicht', 'mit', 'für', 'und', 'die', 'der', 'das', 'grüße', 'bitte'],
  it: ['ciao', 'grazie', 'noi', 'voi', 'è', 'non', 'con', 'per', 'gli', 'una', 'saluti', 'buongiorno'],
  en: ['hello', 'thanks', 'we', 'you', 'is', 'not', 'with', 'for', 'the', 'and', 'please', 'regards', 'our']
};
function detectLanguage(text) {
  const words = ' ' + String(text || '').toLowerCase().replace(/[^a-zà-ÿ\s]/g, ' ').replace(/\s+/g, ' ') + ' ';
  let best = 'en', bestScore = 0;
  for (const [lang, hints] of Object.entries(LANG_HINTS)) {
    const score = hints.reduce((n, h) => n + (words.split(` ${h} `).length - 1), 0);
    if (score > bestScore) { best = lang; bestScore = score; }
  }
  return best;
}

// ---------------------------------------------------------------- facts

const PMS_AND_ENGINES = ['Mews', 'Opera', 'OPERA Cloud', 'Cloudbeds', 'Apaleo', 'Protel', 'SiteMinder', 'D-Edge', 'Availpro', 'SimpleBooking', 'Simple Booking', 'SynXis', 'Synxis', 'Previo', 'Alaric', 'Travelanium', 'HotelRunner', 'Guestline', 'RoomRaccoon', 'Little Hotelier', 'Stays', 'Medialog', 'Misterbooking', 'Reservit', 'Hotelinking', 'Fastbooking', 'Bookassist', 'Profitroom', 'Avvio', 'Net Affinity', 'Clock PMS', 'Hotelogix', 'eZee', 'WebHotelier', 'Vertical Booking', 'Ermes', 'Bedzzle', 'Octorate', 'Smarthotel', 'Sabre', 'Amadeus', 'TravelClick', 'iHotelier', 'Booking.com', 'Expedia', 'HotelBeds', 'Thais', 'Asterio', 'Hoteliga', 'Zak', 'Ericsoft', 'Passepartout', 'Infor', 'Maestro', 'Stayntouch', 'Shiji', 'Oracle'];
const QUINTA_PRODUCTS = ['Velma', 'Q-Data', 'Q-Connect', 'Q-SEO', 'Q-Mail', 'Q-Voice', 'Q-Share', 'Q-Storage', 'Q-Settings', 'Q-Sales', 'Q-Task', 'Q-Automate', 'Q-Hub', 'Q-Brain', 'Q-Channel', 'Q-Dynamic', 'Q-AD', 'Q-MCP', 'Q_MCP', 'Panorama', 'Q-Analytics', 'Quinta Dashboard', 'pixel', 'widget', 'chatbot', 'WhatsApp'];

function uniq(list) { return [...new Set(list.filter(Boolean))]; }
function findNames(text, names) {
  const found = [];
  for (const name of names) {
    const re = new RegExp(`(^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[-_ ]/g, '[-_ ]?')}([^a-z0-9]|$)`, 'i');
    if (re.test(text)) found.push(name.replace('_', '-'));
  }
  return uniq(found);
}
function extractFacts(text) {
  const t = String(text || '');
  const teamIds = uniq([...t.matchAll(/\b(?:team\s*id|qt\s*id|quinta\s*id|account\s*id|hotel\s*id|property\s*id|id\s*(?:qt|quinta)?|team)\s*(?:is|est|es|ist|è|=|:|#|n°|no\.?)?\s*[:#=\-]?\s*\(?(\d{2,6})\)?/gi)].map(m => m[1]));
  const bookingRefs = uniq([...t.matchAll(/\b(?:booking|réservation|reservation|reserva|buchung|prenotazione|confirmation|conf\.?|resa)\s*(?:number|n°|no\.?|nr\.?|#|id|ref(?:erence)?)?\s*[:#]?\s*([A-Z0-9]{5,20})\b/gi)].map(m => m[1]).filter(v => /\d/.test(v)));
  const urls = uniq([...t.matchAll(/https?:\/\/[^\s<>"')]+/gi)].map(m => m[0].replace(/[.,;]+$/, ''))).slice(0, 6);
  const jiraKeys = uniq([...t.matchAll(/\b(Q[ST]-\d{2,6})\b/gi)].map(m => m[1].toUpperCase()));
  const dates = uniq([...t.matchAll(/\b(\d{1,2}[\/.]\d{1,2}(?:[\/.]\d{2,4})?)\b/g)].map(m => m[1])).slice(0, 6);
  const emails = uniq([...t.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)].map(m => m[0].toLowerCase())).slice(0, 6);
  return { teamIds, bookingRefs, urls, jiraKeys, dates, emails, systems: findNames(t, PMS_AND_ENGINES), products: findNames(t, QUINTA_PRODUCTS), hasAttachmentMention: /\b(attached|attachment|screenshot|capture d'écran|ci-joint|pièce jointe|adjunto|captura|anhang|screenshot|allegato)\b/i.test(t) };
}

// ---------------------------------------------------------------- topics

const TOPICS = [
  { key: 'integration', label: 'integration / sync', re: /\b(integrat|sync|synchroni|mapping|map(ped|ping)?|connect(ion|or)?|interface|api key|credentials|pms|channel manager|booking engine|moteur de r[ée]servation|interfa[cz])/i },
  { key: 'pixel', label: 'tracking pixel', re: /\b(pixel|tracking|conversion|analytics tag|gtm|tag manager|utm)\b/i },
  { key: 'velma', label: 'Velma answers', re: /\b(velma|chatbot|bot|assistant|answer(s|ed)?|r[ée]pond|r[ée]ponse|respuesta|dialog(ue)?|intent|conversation)\b/i },
  { key: 'qdata', label: 'hotel content (Q-Data)', re: /\b(q-?data|content|contenu|information|info(s)?|faq|amenit|room type|chambre|policy|politique|horaires|opening hours|update the|mettre à jour|actualizar)\b/i },
  { key: 'access', label: 'account access', re: /\b(login|log in|password|mot de passe|contraseña|access|accès|acceso|user(s)? account|new user|add (a )?user|compte|cuenta|permission|role|2fa|reset)\b/i },
  { key: 'install', label: 'installation / activation', re: /\b(install|activate|activat|enable|set ?up|setup|onboard|launch|go live|mise en place|instal|activar|aktivier)\b/i },
  { key: 'billing', label: 'billing / contract', re: /\b(invoice|facture|factura|billing|payment|paiement|pago|contract|contrat|contrato|cancel|résili|subscription|abonnement|price|prix|precio)\b/i },
  { key: 'bug', label: 'something broken', re: /\b(error|erreur|bug|not working|doesn'?t work|does not work|ne fonctionne|no funciona|funktioniert nicht|non funziona|broken|issue|problem|probl[eè]me|failed|fail(s|ing)?|crash|down|blank|missing|disappeared)\b/i }
];
function detectTopics(text) { return TOPICS.filter(t => t.re.test(text)); }

const MISSING_RULES = {
  integration: [
    { need: f => !f.systems.length, ask: 'Which PMS / booking engine is concerned', key: 'system' },
    { need: f => !f.teamIds.length, ask: 'The Quinta team ID of the hotel', key: 'teamId' },
    { need: f => !f.bookingRefs.length && !f.dates.length, ask: 'An example booking (reference or dates) that did not sync', key: 'example' }
  ],
  pixel: [
    { need: f => !f.systems.length, ask: 'Which booking engine the pixel is for', key: 'system' },
    { need: f => !f.urls.length, ask: 'The hotel website / booking engine URL', key: 'url' },
    { need: f => !f.teamIds.length, ask: 'The Quinta team ID of the hotel', key: 'teamId' }
  ],
  velma: [
    { need: f => !f.teamIds.length, ask: 'The Quinta team ID of the hotel', key: 'teamId' },
    { need: f => !f.hasAttachmentMention && !f.urls.length, ask: 'An example conversation or a screenshot of the wrong answer', key: 'example' }
  ],
  qdata: [
    { need: f => !f.teamIds.length, ask: 'The Quinta team ID of the hotel', key: 'teamId' }
  ],
  access: [
    { need: f => !f.emails.length, ask: 'The e-mail address of the user concerned', key: 'email' },
    { need: f => !f.teamIds.length, ask: 'The Quinta team ID / account concerned', key: 'teamId' }
  ],
  install: [
    { need: f => !f.teamIds.length, ask: 'The Quinta team ID of the hotel', key: 'teamId' }
  ],
  bug: [
    { need: f => !f.teamIds.length, ask: 'The Quinta team ID of the hotel', key: 'teamId' },
    { need: f => !f.hasAttachmentMention, ask: 'A screenshot or the exact error message', key: 'example' },
    { need: f => !f.dates.length, ask: 'When it started', key: 'when' }
  ]
};

// ---------------------------------------------------------------- sentence scoring

const REQUEST_RE = /\b(please|could you|can you|would you|we need|i need|we would like|i would like|kindly|is it possible|merci de|pourriez-vous|pouvez-vous|pourrais-tu|nous souhaitons|je souhaite|serait-il possible|besoin|por favor|podr[ií]as|podr[ií]an|necesitamos|quisiera|me gustar[ií]a|bitte|könnten sie|können sie|wir möchten|potreste|potete|vorremmo|per favore)\b/i;
const PROBLEM_RE = TOPICS.find(t => t.key === 'bug').re;
const FILLER_RE = /^(hello|hi|dear|bonjour|bonsoir|hola|buenos|hallo|guten|ciao|buongiorno|thank you|thanks|merci|gracias|danke|grazie|i hope|j'esp[eè]re|espero|best|kind regards|cordialement|regards|have a (nice|good))/i;
function scoreSentence(s) {
  let score = 0;
  if (/\?/.test(s)) score += 3;
  if (REQUEST_RE.test(s)) score += 3;
  if (PROBLEM_RE.test(s)) score += 2;
  if (findNames(s, QUINTA_PRODUCTS).length || findNames(s, PMS_AND_ENGINES).length) score += 1.5;
  if (/\d{3,}/.test(s)) score += 0.5;
  if (FILLER_RE.test(s)) score -= 4;
  if (s.length < 25) score -= 1;
  if (s.length > 260) score -= 1;
  return score;
}

// ---------------------------------------------------------------- search (BM25)

function bm25Index(docs) {
  const tf = docs.map(d => { const m = new Map(); tokens(d.text).forEach(w => m.set(w, (m.get(w) || 0) + 1)); return m; });
  const df = new Map();
  tf.forEach(m => m.forEach((_, w) => df.set(w, (df.get(w) || 0) + 1)));
  const lens = tf.map(m => [...m.values()].reduce((a, b) => a + b, 0));
  const avg = lens.reduce((a, b) => a + b, 0) / (lens.length || 1) || 1;
  return function search(query, k = 5) {
    const q = uniq(tokens(query));
    const N = docs.length;
    return docs.map((d, i) => {
      let s = 0;
      for (const w of q) {
        const f = tf[i].get(w) || 0;
        if (!f) continue;
        const idf = Math.log(1 + (N - (df.get(w) || 0) + 0.5) / ((df.get(w) || 0) + 0.5));
        s += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * lens[i] / avg));
      }
      return { doc: d, score: s * (d.weight || 1) };
    }).filter(r => r.score > 0).sort((a, b) => b.score - a.score).slice(0, k);
  };
}

// ---------------------------------------------------------------- helpers

function ago(ms, now) {
  if (!ms) return null;
  const mins = Math.max(0, Math.round((now - ms) / 60000));
  if (mins < 60) return `${mins} min`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} days`;
}
function clip(s, n) { const t = normalizeSpace(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; }
function firstName(name, email) {
  const n = normalizeSpace(name).replace(/["']/g, '');
  if (n && !/@/.test(n) && !/^(reservations?|info|contact|reception|booking|sales|front ?desk|hotel)/i.test(n)) return n.split(/[\s,]+/)[0];
  return '';
}

const REPLY_TEXT = {
  en: { hi: n => (n ? `Hello ${n},` : 'Hello,'), thanks: 'Thank you for your message.', look: t => `We are looking into the ${t} and will come back to you shortly.`, ask: 'To move forward, could you please send us:', jira: 'Our technical team is working on it and we will update you as soon as we have news.', test: 'The fix has been deployed on our side. Could you please check and confirm that everything works as expected?', bye: 'Kind regards,' },
  fr: { hi: n => (n ? `Bonjour ${n},` : 'Bonjour,'), thanks: 'Merci pour votre message.', look: t => `Nous regardons ce point (${t}) et revenons vers vous rapidement.`, ask: 'Pour avancer, pourriez-vous nous transmettre :', jira: 'Notre équipe technique travaille dessus et nous vous tiendrons informé(e) dès que nous aurons du nouveau.', test: 'La correction a été déployée de notre côté. Pourriez-vous vérifier et nous confirmer que tout fonctionne ?', bye: 'Cordialement,' },
  es: { hi: n => (n ? `Hola ${n},` : 'Hola,'), thanks: 'Gracias por su mensaje.', look: t => `Estamos revisando este punto (${t}) y volveremos a usted en breve.`, ask: 'Para avanzar, ¿podría enviarnos?:', jira: 'Nuestro equipo técnico está trabajando en ello y le informaremos en cuanto tengamos novedades.', test: 'La corrección ya está desplegada. ¿Podría comprobarlo y confirmarnos que todo funciona correctamente?', bye: 'Saludos cordiales,' },
  de: { hi: n => (n ? `Hallo ${n},` : 'Hallo,'), thanks: 'Vielen Dank für Ihre Nachricht.', look: t => `Wir prüfen das Thema (${t}) und melden uns in Kürze.`, ask: 'Damit wir weitermachen können, senden Sie uns bitte:', jira: 'Unser technisches Team arbeitet daran, wir melden uns, sobald es Neuigkeiten gibt.', test: 'Die Korrektur ist bei uns live. Könnten Sie bitte prüfen und bestätigen, dass alles funktioniert?', bye: 'Mit freundlichen Grüßen,' },
  it: { hi: n => (n ? `Buongiorno ${n},` : 'Buongiorno,'), thanks: 'Grazie per il suo messaggio.', look: t => `Stiamo verificando questo punto (${t}) e le risponderemo a breve.`, ask: 'Per procedere, potrebbe inviarci:', jira: 'Il nostro team tecnico ci sta lavorando e la aggiorneremo appena possibile.', test: 'La correzione è stata applicata. Potrebbe verificare e confermarci che tutto funziona?', bye: 'Cordiali saluti,' }
};
const ASK_TRANSLATIONS = {
  fr: { 'Which PMS / booking engine is concerned': 'le PMS / moteur de réservation concerné', 'The Quinta team ID of the hotel': "l'identifiant Quinta (team ID) de l'hôtel", 'An example booking (reference or dates) that did not sync': "un exemple de réservation (référence ou dates) qui n'est pas remontée", 'Which booking engine the pixel is for': 'le moteur de réservation concerné par le pixel', 'The hotel website / booking engine URL': "l'URL du site / du moteur de réservation", 'An example conversation or a screenshot of the wrong answer': "un exemple de conversation ou une capture d'écran de la réponse", 'The e-mail address of the user concerned': "l'adresse e-mail de l'utilisateur concerné", 'The Quinta team ID / account concerned': "l'identifiant Quinta / le compte concerné", 'A screenshot or the exact error message': "une capture d'écran ou le message d'erreur exact", 'When it started': 'depuis quand le problème se produit' },
  es: { 'Which PMS / booking engine is concerned': 'el PMS / motor de reservas afectado', 'The Quinta team ID of the hotel': 'el ID de Quinta (team ID) del hotel', 'An example booking (reference or dates) that did not sync': 'un ejemplo de reserva (referencia o fechas) que no se sincronizó', 'Which booking engine the pixel is for': 'el motor de reservas del píxel', 'The hotel website / booking engine URL': 'la URL de la web / motor de reservas', 'An example conversation or a screenshot of the wrong answer': 'un ejemplo de conversación o una captura de la respuesta', 'The e-mail address of the user concerned': 'el e-mail del usuario afectado', 'The Quinta team ID / account concerned': 'el ID de Quinta / la cuenta afectada', 'A screenshot or the exact error message': 'una captura o el mensaje de error exacto', 'When it started': 'desde cuándo ocurre' }
};

// ---------------------------------------------------------------- analysis

/* material: {
     ticket: { subject, senderName, senderEmail, companyName, status, priority, category, assignedAgent, csAgent, createdAt, resolvedAt, slaResetAt, jiraTicketKey, ticketNumber },
     thread: [{ fromName, from, at (ms), text, fromClient }]   oldest first (may be empty)
     message: string   latest stored message text (fallback when no thread)
     notes:   [{ author, text, ts (ms), auto }]
     history: [{ at (ms), type, from, to, by }]
     jira:    { key, status } | null
     similar: [{ ticketNumber, externalId, subject, company, status, agent, why, lastNote: { text, by, at } }]
     templates: [{ id, name, body }]
     now: ms
   } */
function analyze(material, question = '') {
  const now = material.now || Date.now();
  const t = material.ticket || {};
  const thread = Array.isArray(material.thread) ? material.thread : [];
  const clientMsgs = thread.filter(m => m.fromClient);
  const lastClient = clientMsgs[clientMsgs.length - 1] || null;
  const lastUs = [...thread].reverse().find(m => !m.fromClient) || null;
  const latestText = newPartOfMail(lastClient?.text || material.message || '');
  const firstText = newPartOfMail(clientMsgs[0]?.text || '');
  const allClientText = [firstText, ...clientMsgs.slice(1).map(m => newPartOfMail(m.text))].join('\n') || latestText;
  const notes = (material.notes || []).filter(n => n && normalizeSpace(n.text));
  const humanNotes = notes.filter(n => !n.auto);
  const scanText = `${t.subject || ''}\n${allClientText}\n${humanNotes.map(n => n.text).join('\n')}`;
  const facts = extractFacts(scanText);
  const topics = detectTopics(`${t.subject || ''}\n${allClientText}`);
  const lang = detectLanguage(latestText || allClientText || t.subject);
  const status = String(t.status || 'New');

  // What it is about: the subject plus the most telling sentences of the client's mail.
  const sents = sentences(allClientText);
  const ranked = sents.map((s, i) => ({ s, i, score: scoreSentence(s) })).sort((a, b) => b.score - a.score);
  const top = ranked.filter(r => r.score > 0).slice(0, 2).sort((a, b) => a.i - b.i).map(r => clip(r.s, 220));
  const topicText = topics.length ? topics.slice(0, 2).map(x => x.label).join(' and ') : null;
  const about = [
    `${t.companyName && t.companyName !== 'Ticket' ? t.companyName : (t.senderName || t.senderEmail || 'The client')} writes about "${clip(t.subject || '(no subject)', 120)}"${topicText ? ` (${topicText})` : ''}.`,
    ...top
  ];
  const factBits = [
    facts.products.length ? `Products: ${facts.products.join(', ')}` : null,
    facts.systems.length ? `Systems: ${facts.systems.join(', ')}` : null,
    facts.teamIds.length ? `Team ID: ${facts.teamIds.join(', ')}` : null,
    facts.bookingRefs.length ? `Booking refs: ${facts.bookingRefs.slice(0, 4).join(', ')}` : null
  ].filter(Boolean);
  const summary = about.join(' ') + (factBits.length ? ` ${factBits.join(' · ')}.` : '');

  // What they want: the strongest request or question.
  const want = ranked.find(r => /\?/.test(r.s) || REQUEST_RE.test(r.s)) || ranked.find(r => PROBLEM_RE.test(r.s)) || ranked[0];
  const clientWants = want ? clip(want.s, 240) : (t.subject ? `See the subject: "${clip(t.subject, 140)}" (the message has no clear request).` : 'The message has no clear request.');

  // Where it stands: status, who is waiting on whom, the last note, Jira.
  const clientAt = lastClient?.at || (t.slaResetAt ? new Date(t.slaResetAt).getTime() : (t.createdAt ? new Date(t.createdAt).getTime() : 0));
  const usAt = Math.max(lastUs?.at || 0, ...humanNotes.map(n => Number(n.ts) || 0), 0);
  const lastNote = humanNotes[humanNotes.length - 1];
  const stand = [];
  stand.push(`${status}${t.assignedAgent ? `, with ${t.assignedAgent}` : ', not assigned'}${t.csAgent ? ` (CS: ${t.csAgent})` : ''}.`);
  if (/resolved|closed/i.test(status)) stand.push(`Resolved${t.resolvedAt ? ` ${ago(new Date(t.resolvedAt).getTime(), now)} ago` : ''}.`);
  else if (/waiting on contact/i.test(status)) stand.push(`Waiting for the client${usAt ? ` since our last update ${ago(usAt, now)} ago` : ''}.`);
  else if (clientAt && clientAt > usAt) stand.push(`The client has been waiting for us for ${ago(clientAt, now)}${lastUs ? '' : ' and has had no reply in this thread yet'}.`);
  else if (usAt) stand.push(`Our last action was ${ago(usAt, now)} ago.`);
  if (lastNote) stand.push(`Last note by ${lastNote.author || '?'} (${ago(Number(lastNote.ts), now)} ago): "${clip(lastNote.text, 160)}"`);
  if (material.jira?.key) stand.push(`Linked to ${material.jira.key}${material.jira.status ? ` (${material.jira.status} in Jira)` : ''}.`);
  else if (facts.jiraKeys.length) stand.push(`Mentions ${facts.jiraKeys.join(', ')}, but no Jira issue is linked on the card.`);
  const moves = (material.history || []).filter(h => /status/.test(h.type));
  const reassigns = (material.history || []).filter(h => /assignedAgent/.test(h.type));
  if (reassigns.length >= 3) stand.push(`Reassigned ${reassigns.length} times so far.`);
  const whereItStands = stand.join(' ');

  // Still missing, by topic.
  const missing = [];
  const seen = new Set();
  topics.forEach(tp => (MISSING_RULES[tp.key] || []).forEach(rule => {
    if (seen.has(rule.key) || !rule.need(facts)) return;
    seen.add(rule.key); missing.push(rule.ask);
  }));
  const missingInfo = /resolved|closed/i.test(status) ? [] : missing.slice(0, 4);

  // Past tickets that help: resolved ones with a note saying what was done come first.
  const relatedTickets = (material.similar || [])
    .filter(s => s.status === 'res' && s.lastNote?.text)
    .slice(0, 3)
    .map(s => ({ ticketNumber: s.ticketNumber, howItHelps: `${s.why?.length ? `${s.why.join(', ')}. ` : ''}Solved by ${s.lastNote.by}: "${clip(s.lastNote.text, 180)}"` }));

  // Next steps, from the state of things.
  const steps = [];
  const resolved = /resolved|closed/i.test(status);
  if (!t.assignedAgent && !resolved) steps.push('Assign a support agent.');
  if (resolved) {
    if (clientAt && clientAt > (t.resolvedAt ? new Date(t.resolvedAt).getTime() : 0)) steps.push('The client wrote after it was resolved: read the new message and re-open if needed.');
    else steps.push('Nothing to do unless the client writes again.');
  } else {
    if (material.jira?.key && /validated|resolved|tested|done/i.test(material.jira.status || '')) steps.push(`${material.jira.key} is ${material.jira.status}: test the fix with the client and move the ticket to Due for test.`);
    else if (material.jira?.key) steps.push(`Follow ${material.jira.key} in Jira and keep the client updated.`);
    if (facts.jiraKeys.length && !material.jira?.key) steps.push(`Link ${facts.jiraKeys[0]} to the card so its status is tracked.`);
    if (missingInfo.length) steps.push(`Ask the client for: ${missingInfo.map(m => m.charAt(0).toLowerCase() + m.slice(1)).join('; ')}.`);
    if (relatedTickets.length) steps.push(`Check how ${relatedTickets[0].ticketNumber} was solved - it looks like the same kind of request.`);
    if (/waiting on contact/i.test(status) && usAt && now - usAt > 3 * 86400000) steps.push(`No answer from the client for ${ago(usAt, now)}: send a reminder, or resolve if they no longer need help.`);
    else if (clientAt > usAt && !/waiting on contact/i.test(status)) steps.push('Reply to the client - they are waiting on us.');
    if (topics.some(x => x.key === 'bug') && !material.jira?.key && !missingInfo.length) steps.push('If it is confirmed on our side, open a Jira issue and link it to the card.');
  }
  const nextSteps = uniq(steps).slice(0, 5);

  // A reply in the client's language.
  const L = REPLY_TEXT[lang] || REPLY_TEXT.en;
  const asks = missingInfo.map(m => (ASK_TRANSLATIONS[lang]?.[m] || m.charAt(0).toLowerCase() + m.slice(1)));
  let suggestedReply = '';
  if (!resolved) {
    const body = [L.hi(firstName(lastClient?.fromName || t.senderName, t.senderEmail)), '', L.thanks];
    if (asks.length) body.push(L.ask, ...asks.map(a => `- ${a}`));
    else if (material.jira?.key && /validated|resolved|tested|done/i.test(material.jira.status || '')) body.push(L.test);
    else if (material.jira?.key) body.push(L.jira);
    else body.push(L.look(topicText || clip(t.subject || '', 60)));
    body.push('', L.bye);
    suggestedReply = body.join('\n');
  }

  // Templates that fit: BM25 over template names and bodies.
  const tplSearch = bm25Index((material.templates || []).map(tp => ({ id: tp.id, name: tp.name, body: tp.body, text: `${tp.name} ${tp.name} ${tp.body}` })));
  const templates = tplSearch(`${t.subject || ''} ${latestText} ${topics.map(x => x.label).join(' ')}`, 3)
    .filter(r => r.score > 1.5).map(r => ({ id: r.doc.id, name: r.doc.name, body: r.doc.body }));

  // A typed question: answered from the ticket's own data when it is about
  // the ticket itself, else by searching the thread, notes, similar tickets and templates.
  let answer = '';
  let sources = [];
  if (question) {
    const q = question.toLowerCase();
    const direct = [];
    if (/\b(who|qui|quién|wer)\b/.test(q) && /\b(assign|owner|agent|handl|responsible|charge)/.test(q)) direct.push(`Support agent: ${t.assignedAgent || 'nobody'}; CS owner: ${t.csAgent || 'nobody'}.`);
    if (/\b(jira|qs-|qt-)/.test(q)) direct.push(material.jira?.key ? `Linked to ${material.jira.key}${material.jira.status ? `, status ${material.jira.status}` : ''}.` : 'No Jira issue is linked to this ticket.');
    if (/\b(status|where|stand|state|waiting|statut|estado)\b/.test(q) && !/\b(jira|qs-|qt-)/.test(q)) direct.push(whereItStands);
    if (/\b(team ?id|id)\b/.test(q) && facts.teamIds.length) direct.push(`Team ID mentioned: ${facts.teamIds.join(', ')}.`);
    if (/\b(pms|booking engine|system|moteur)\b/.test(q)) direct.push(facts.systems.length ? `Systems mentioned: ${facts.systems.join(', ')}.` : 'No PMS or booking engine is named in the thread.');
    if (/\b(when|since|quand|cuándo|date)\b/.test(q)) direct.push(`Opened ${t.createdAt ? `${ago(new Date(t.createdAt).getTime(), now)} ago` : '?'}; last client message ${clientAt ? `${ago(clientAt, now)} ago` : 'unknown'}.`);
    const docs = [];
    thread.forEach(m => sentences(newPartOfMail(m.text)).forEach(s => docs.push({ text: s, src: `${m.fromClient ? 'Client' : 'Us'} · ${m.fromName || m.from || ''}`, weight: 1.2 })));
    if (!thread.length) sentences(latestText).forEach(s => docs.push({ text: s, src: 'Client message', weight: 1.2 }));
    notes.forEach(n => sentences(n.text).forEach(s => docs.push({ text: s, src: `Note by ${n.author || '?'}`, weight: 1.1 })));
    (material.similar || []).forEach(sm => { if (sm.lastNote?.text) sentences(sm.lastNote.text).forEach(s => docs.push({ text: s, src: `${sm.ticketNumber} (${sm.status === 'res' ? 'resolved' : 'open'}) note by ${sm.lastNote.by}`, weight: sm.status === 'res' ? 1 : 0.8 })); });
    (material.templates || []).forEach(tp => sentences(tp.body).forEach(s => docs.push({ text: s, src: `Template "${tp.name}"`, weight: 0.7 })));
    const hits = bm25Index(docs)(question, 4).filter(h => h.score > 0.8);
    sources = hits.map(h => ({ text: clip(h.doc.text, 260), from: h.doc.src }));
    if (direct.length) answer = direct.join(' ');
    else if (hits.length) answer = `Best match - ${hits[0].doc.src}: "${clip(hits[0].doc.text, 260)}"${hits.length > 1 ? ' Other relevant passages are listed below.' : ''}`;
    else answer = "I couldn't find anything about that in this ticket, its notes, similar tickets or the templates.";
  }

  const material_ = (sents.length ? 1 : 0) + (notes.length ? 1 : 0) + (thread.length > 1 ? 1 : 0) + (relatedTickets.length ? 1 : 0);
  const confidence = material_ >= 3 ? 'high' : material_ >= 2 ? 'medium' : 'low';
  return { summary, clientWants, whereItStands, nextSteps, missingInfo, suggestedReply, relatedTickets, templates, facts, language: lang, answer, sources, confidence };
}

module.exports = { analyze, htmlToText, newPartOfMail, extractFacts, detectLanguage, detectTopics, bm25Index, sentences };
