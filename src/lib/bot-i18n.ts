export type BotLanguage = "en" | "hi" | "gu";

type Messages = {
  chooseDoctor: string;
  replyNumber: (max: number) => string;
  dayPrompt: (doctor: string) => string;
  noDays: (doctor: string) => string;
  dayNotOpen: string;
  askName: string;
  nameAgain: string;
  askGender: string;
  genders: [string, string, string];
  askAge: string;
  ageAgain: string;
  askGuardian: string;
  guardianAgain: string;
  consent: (clinic: string) => string;
  consentOptions: [string, string];
  consentDeclined: string;
  confirmed: string;
  tryAgain: (reason: string) => string;
  noActive: string;
  noActiveCancel: string;
  noActiveChange: string;
  status: (doctor: string, date: string, token: number, status: string) => string;
  cancelled: (token: number) => string;
  cancelPick: (visits: string) => string;
  cancelOption: (token: number) => string;
  cancelKeep: string;
  cancelKept: string;
  changePrompt: string;
  changePick: (visits: string) => string;
  moved: (date: string) => string;
  rebookNone: string;
  noDoctors: (contact: string) => string;
  paused: (clinic: string, contact: string) => string;
  stopped: string;
  resumed: string;
  languageHint: string;
  textOnly: string;
};

/** Translated by hand from the English. Ask a native speaker to read the consent line before launch. */
const messages: Record<BotLanguage, Messages> = {
  en: {
    chooseDoctor: "Choose a doctor:",
    replyNumber: (max) => `Reply with a number from 1 to ${max}.`,
    dayPrompt: (doctor) => `${doctor} is open on these days. Reply with a number, today, tomorrow, or a date like 2026-12-31.`,
    noDays: (doctor) => `${doctor} is open on no upcoming day right now. Reply MENU to start again.`,
    dayNotOpen: "That day is not open.",
    askName: "What is the patient's name?",
    nameAgain: "Please send the patient's name.",
    askGender: "What is the patient's gender?",
    genders: ["Male", "Female", "Other"],
    askAge: "What is the patient's age?",
    ageAgain: "Reply with an age from 0 to 120.",
    askGuardian: "A parent or guardian must book for a patient under 18. What is their name?",
    guardianAgain: "Please send the guardian's name.",
    consent: (clinic) => `${clinic} will store your name, phone, and age to manage the queue and send visit messages on WhatsApp. Reply YES to agree.`,
    consentOptions: ["Yes", "No"],
    consentDeclined: "No problem. Nothing was saved. Reply menu when you want to start again.",
    confirmed: "Confirmed. Your token message is on the way.",
    tryAgain: (reason) => `${reason} Reply MENU to try again.`,
    noActive: "You have no active visit.",
    noActiveCancel: "You have no active visit to cancel.",
    noActiveChange: "You have no active visit to change. Reply MENU to book a new one.",
    status: (doctor, date, token, status) => `${doctor} on ${date}. Token ${token}. Status: ${status}.`,
    cancelled: (token) => `Token ${token} is cancelled.`,
    cancelPick: (visits) => `Which visit should be cancelled? A cancelled token cannot be brought back.\n\n${visits}`,
    cancelOption: (token) => `Cancel token ${token}`,
    cancelKeep: "Keep it",
    cancelKept: "OK, nothing was cancelled. Your visit stays booked.",
    changePrompt: "Choose a new day for your visit. Reply with a number or a date like 2026-12-31.",
    changePick: (visits) => `Which visit do you want to move?\n\n${visits}`,
    moved: (date) => `Your visit is moved to ${date}. A new token confirmation is on the way.`,
    rebookNone: "We could not find a recent missed visit. Reply MENU to book a new one.",
    noDoctors: (contact) => `No doctor is available for booking right now. Please contact the clinic reception${contact}.`,
    paused: (clinic, contact) => `*${clinic}*\n\nWhatsApp booking is paused right now. Please contact the clinic reception${contact}.`,
    stopped: "You will no longer get recall and reminder offers from this clinic. Messages about visits you book will still come. Reply START to turn them back on.",
    resumed: "Reminders are back on.",
    languageHint: "हिंदी के लिए HINDI लिखें · ગુજરાતી માટે GUJARATI લખો",
    textOnly: "Thanks, the clinic can see your message. This booking line reads text only: reply MENU to book, STATUS for your token, or call the clinic for anything else.",
  },
  hi: {
    chooseDoctor: "डॉक्टर चुनें:",
    replyNumber: (max) => `कृपया 1 से ${max} के बीच नंबर भेजें।`,
    dayPrompt: (doctor) => `${doctor} इन दिनों उपलब्ध हैं। नंबर, आज, कल या 2026-12-31 जैसी तारीख भेजें।`,
    noDays: (doctor) => `${doctor} अभी किसी आने वाले दिन उपलब्ध नहीं हैं। दोबारा शुरू करने के लिए MENU भेजें।`,
    dayNotOpen: "उस दिन बुकिंग उपलब्ध नहीं है।",
    askName: "मरीज़ का नाम क्या है?",
    nameAgain: "कृपया मरीज़ का नाम भेजें।",
    askGender: "मरीज़ का लिंग क्या है?",
    genders: ["पुरुष", "महिला", "अन्य"],
    askAge: "मरीज़ की उम्र क्या है?",
    ageAgain: "कृपया 0 से 120 के बीच उम्र भेजें।",
    askGuardian: "18 साल से कम उम्र के मरीज़ की बुकिंग माता-पिता या अभिभावक को करनी होगी। उनका नाम क्या है?",
    guardianAgain: "कृपया अभिभावक का नाम भेजें।",
    consent: (clinic) => `${clinic} कतार संभालने और WhatsApp पर विज़िट के संदेश भेजने के लिए आपका नाम, फ़ोन और उम्र सुरक्षित रखेगा। सहमति के लिए हाँ या YES भेजें।`,
    consentOptions: ["हाँ", "नहीं"],
    consentDeclined: "कोई बात नहीं। कुछ भी सेव नहीं हुआ। दोबारा शुरू करने के लिए MENU भेजें।",
    confirmed: "बुकिंग पक्की हो गई। आपका टोकन संदेश आ रहा है।",
    tryAgain: (reason) => `${reason} दोबारा कोशिश के लिए MENU भेजें।`,
    noActive: "आपकी कोई चालू विज़िट नहीं है।",
    noActiveCancel: "रद्द करने के लिए कोई चालू विज़िट नहीं है।",
    noActiveChange: "बदलने के लिए कोई चालू विज़िट नहीं है। नई बुकिंग के लिए MENU भेजें।",
    status: (doctor, date, token, status) => `${doctor}, ${date}। टोकन ${token}। स्थिति: ${status}।`,
    cancelled: (token) => `टोकन ${token} रद्द हो गया है।`,
    cancelPick: (visits) => `कौन-सी विज़िट रद्द करनी है? रद्द टोकन वापस नहीं मिलता।\n\n${visits}`,
    cancelOption: (token) => `टोकन ${token} रद्द करें`,
    cancelKeep: "रहने दें",
    cancelKept: "ठीक है, कुछ रद्द नहीं हुआ। आपकी विज़िट बुक है।",
    changePrompt: "अपनी विज़िट के लिए नया दिन चुनें। नंबर या 2026-12-31 जैसी तारीख भेजें।",
    changePick: (visits) => `कौन-सी विज़िट बदलनी है?\n\n${visits}`,
    moved: (date) => `आपकी विज़िट ${date} पर कर दी गई है। नया टोकन संदेश आ रहा है।`,
    rebookNone: "हाल की कोई छूटी हुई विज़िट नहीं मिली। नई बुकिंग के लिए MENU भेजें।",
    noDoctors: (contact) => `अभी बुकिंग के लिए कोई डॉक्टर उपलब्ध नहीं है। कृपया क्लिनिक रिसेप्शन से संपर्क करें${contact}।`,
    paused: (clinic, contact) => `*${clinic}*\n\nWhatsApp बुकिंग अभी बंद है। कृपया क्लिनिक रिसेप्शन से संपर्क करें${contact}।`,
    stopped: "अब आपको इस क्लिनिक से रिकॉल और रिमाइंडर ऑफ़र नहीं मिलेंगे। बुक की गई विज़िट के संदेश आते रहेंगे। दोबारा चालू करने के लिए START भेजें।",
    resumed: "रिमाइंडर फिर से चालू हो गए हैं।",
    languageHint: "For English send ENGLISH · ગુજરાતી માટે GUJARATI લખો",
    textOnly: "धन्यवाद, क्लिनिक आपका संदेश देख सकता है। यह बुकिंग लाइन सिर्फ़ टेक्स्ट पढ़ती है: बुकिंग के लिए MENU, टोकन के लिए STATUS भेजें, या बाकी बातों के लिए क्लिनिक को कॉल करें।",
  },
  gu: {
    chooseDoctor: "ડૉક્ટર પસંદ કરો:",
    replyNumber: (max) => `કૃપા કરીને 1 થી ${max} વચ્ચેનો નંબર મોકલો.`,
    dayPrompt: (doctor) => `${doctor} આ દિવસોમાં ઉપલબ્ધ છે. નંબર, આજે, કાલે અથવા 2026-12-31 જેવી તારીખ મોકલો.`,
    noDays: (doctor) => `${doctor} હમણાં કોઈ આવતા દિવસે ઉપલબ્ધ નથી. ફરી શરૂ કરવા MENU મોકલો.`,
    dayNotOpen: "તે દિવસે બુકિંગ ઉપલબ્ધ નથી.",
    askName: "દર્દીનું નામ શું છે?",
    nameAgain: "કૃપા કરીને દર્દીનું નામ મોકલો.",
    askGender: "દર્દીની જાતિ શું છે?",
    genders: ["પુરુષ", "સ્ત્રી", "અન્ય"],
    askAge: "દર્દીની ઉંમર કેટલી છે?",
    ageAgain: "કૃપા કરીને 0 થી 120 વચ્ચેની ઉંમર મોકલો.",
    askGuardian: "18 વર્ષથી નાના દર્દીનું બુકિંગ માતા-પિતા અથવા વાલીએ કરવું પડશે. તેમનું નામ શું છે?",
    guardianAgain: "કૃપા કરીને વાલીનું નામ મોકલો.",
    consent: (clinic) => `${clinic} કતાર સંભાળવા અને WhatsApp પર મુલાકાતના સંદેશા મોકલવા માટે તમારું નામ, ફોન અને ઉંમર સાચવશે. સંમતિ માટે હા અથવા YES મોકલો.`,
    consentOptions: ["હા", "ના"],
    consentDeclined: "કોઈ વાંધો નહીં. કંઈ સાચવ્યું નથી. ફરી શરૂ કરવા MENU મોકલો.",
    confirmed: "બુકિંગ પાકું થયું. તમારો ટોકન સંદેશ આવી રહ્યો છે.",
    tryAgain: (reason) => `${reason} ફરી પ્રયાસ માટે MENU મોકલો.`,
    noActive: "તમારી કોઈ ચાલુ મુલાકાત નથી.",
    noActiveCancel: "રદ કરવા માટે કોઈ ચાલુ મુલાકાત નથી.",
    noActiveChange: "બદલવા માટે કોઈ ચાલુ મુલાકાત નથી. નવા બુકિંગ માટે MENU મોકલો.",
    status: (doctor, date, token, status) => `${doctor}, ${date}. ટોકન ${token}. સ્થિતિ: ${status}.`,
    cancelled: (token) => `ટોકન ${token} રદ થયો છે.`,
    cancelPick: (visits) => `કઈ મુલાકાત રદ કરવી છે? રદ થયેલો ટોકન પાછો મળતો નથી.\n\n${visits}`,
    cancelOption: (token) => `ટોકન ${token} રદ કરો`,
    cancelKeep: "રહેવા દો",
    cancelKept: "બરાબર, કંઈ રદ થયું નથી. તમારી મુલાકાત બુક છે.",
    changePrompt: "તમારી મુલાકાત માટે નવો દિવસ પસંદ કરો. નંબર અથવા 2026-12-31 જેવી તારીખ મોકલો.",
    changePick: (visits) => `કઈ મુલાકાત બદલવી છે?\n\n${visits}`,
    moved: (date) => `તમારી મુલાકાત ${date} પર ખસેડાઈ છે. નવો ટોકન સંદેશ આવી રહ્યો છે.`,
    rebookNone: "તાજેતરની કોઈ ચૂકી ગયેલી મુલાકાત મળી નથી. નવા બુકિંગ માટે MENU મોકલો.",
    noDoctors: (contact) => `હમણાં બુકિંગ માટે કોઈ ડૉક્ટર ઉપલબ્ધ નથી. કૃપા કરીને ક્લિનિક રિસેપ્શનનો સંપર્ક કરો${contact}.`,
    paused: (clinic, contact) => `*${clinic}*\n\nWhatsApp બુકિંગ હમણાં બંધ છે. કૃપા કરીને ક્લિનિક રિસેપ્શનનો સંપર્ક કરો${contact}.`,
    stopped: "હવે તમને આ ક્લિનિક તરફથી રિકૉલ અને રિમાઇન્ડર ઑફર મળશે નહીં. બુક કરેલી મુલાકાતના સંદેશા આવતા રહેશે. ફરી ચાલુ કરવા START મોકલો.",
    resumed: "રિમાઇન્ડર ફરી ચાલુ થયા છે.",
    languageHint: "For English send ENGLISH · हिंदी के लिए HINDI लिखें",
    textOnly: "આભાર, ક્લિનિક તમારો સંદેશ જોઈ શકે છે. આ બુકિંગ લાઇન ફક્ત ટેક્સ્ટ વાંચે છે: બુકિંગ માટે MENU, ટોકન માટે STATUS મોકલો, અથવા બીજી વાત માટે ક્લિનિકને કૉલ કરો.",
  },
};

export function botText(language: BotLanguage): Messages {
  return messages[language];
}

export function isBotLanguage(value: string | undefined): value is BotLanguage {
  return value === "en" || value === "hi" || value === "gu";
}

/** A reply that names a language, in any of the scripts a patient might use. */
export function languageRequest(text: string): BotLanguage | null {
  const word = text.trim().toLowerCase();
  if (word === "english" || word === "अंग्रेज़ी" || word === "અંગ્રેજી") return "en";
  if (word === "hindi" || word === "हिंदी" || word === "हिन्दी") return "hi";
  if (word === "gujarati" || word === "ગુજરાતી" || word === "गुजराती") return "gu";
  return null;
}

/** The language a message is written in, when its script gives that away. */
export function scriptLanguage(text: string): BotLanguage | null {
  if (/[\u0A80-\u0AFF]/.test(text)) return "gu";
  if (/[\u0900-\u097F]/.test(text)) return "hi";
  return null;
}

export type BotKeyword = "menu" | "status" | "cancel" | "change" | "rebook" | "stop" | "start";

const KEYWORDS: Record<string, BotKeyword> = {
  menu: "menu",
  rejoin: "menu",
  "मेनू": "menu",
  "મેનુ": "menu",
  status: "status",
  "स्थिति": "status",
  "સ્થિતિ": "status",
  cancel: "cancel",
  "cancel visit": "cancel",
  "रद्द": "cancel",
  "રદ": "cancel",
  change: "change",
  "change date": "change",
  "बदलें": "change",
  "બદલો": "change",
  rebook: "rebook",
  "book again": "rebook",
  stop: "stop",
  "stop reminders": "stop",
  "बंद": "stop",
  "બંધ": "stop",
  start: "start",
};

export function botKeyword(text: string): BotKeyword | null {
  return KEYWORDS[text.trim().toLowerCase()] ?? null;
}

const CONSENT_WORDS = new Set(["yes", "y", "agree", "i agree", "haan", "han", "ha", "ji", "हाँ", "हां", "जी", "હા", "1"]);

export function isConsent(text: string): boolean {
  const word = text.trim().toLowerCase().replace(/^1[.)]\s*/, "").replace(/[.!।\s]+$/, "");
  return CONSENT_WORDS.has(word);
}

export function isToday(text: string) {
  return ["today", "आज", "આજે"].includes(text.trim().toLowerCase());
}

export function isTomorrow(text: string) {
  return ["tomorrow", "कल", "કાલે"].includes(text.trim().toLowerCase());
}

/** The number at the start of a reply: "2" or a tapped "2. Tue 3 Nov". */
export function parseChoice(text: string): number | null {
  const match = text.trim().match(/^(\d{1,2})(?:[.)\s]|$)/);
  return match ? Number(match[1]) : null;
}

const LOCALES: Record<BotLanguage, string> = { en: "en-IN", hi: "hi-IN", gu: "gu-IN" };

export function dayLabel(isoDate: string, language: BotLanguage) {
  return new Intl.DateTimeFormat(LOCALES[language], { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(
    new Date(`${isoDate}T00:00:00.000Z`),
  );
}
