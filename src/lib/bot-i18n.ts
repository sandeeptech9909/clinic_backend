import { TEMPLATE_BUTTON_KEYWORDS } from "../whatsapp/template-catalog.ts";

export type BotLanguage = "en" | "hi" | "gu";

/** A visit as the bot shows it: one card per visit, the same layout as the template messages. */
export type VisitCard = { patient: string; doctor: string; date: string; queueNo: number; status: string };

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
  visitTitle: string;
  queueShort: string;
  visitsTitle: (count: number) => string;
  visitCard: (visit: VisitCard) => string;
  statusLabel: (status: string) => string;
  cancelled: (queueNo: number) => string;
  /** A second tap on an old cancel list, for a visit that is already gone. */
  alreadyCancelled: (queueNo: number) => string;
  cancelPick: (visits: string) => string;
  cancelOption: (queueNo: number) => string;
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
  /** The menu for a patient who already has a visit booked. */
  menuPrompt: (clinic: string) => string;
  menuButton: string;
  chooseButton: string;
  footer: string;
  /** Button titles: at most 20 characters, because Meta cuts them there. */
  actions: {
    book: string;
    status: string;
    change: string;
    cancel: string;
    location: string;
    timings: string;
    fees: string;
    help: string;
    start: string;
  };
  actionHints: { book: string; status: string; change: string; cancel: string; location: string; timings: string; fees: string; help: string };
  onWay: string;
  late: string;
  help: string;
  /** The first message after "Talk to the clinic": it reached a person. */
  deskGotIt: string;
  followUpNone: string;
  withDoctorNow: string;
  withDoctorNowCancel: string;
  sameDay: (date: string) => string;
  alreadyThatDay: string;
  slotDropped: string;
  confirmedComing: string;
  /** The whole visit in one message, sent in the chat instead of a separate template. */
  bookedCard: (visit: ChatVisit) => string;
  movedCard: (visit: ChatVisit) => string;
};

export type ChatVisit = { patient: string; doctor: string; date: string; time: string | null; queueNo: number; link: string };

/** Translated by hand from the English. Ask a native speaker to read the consent line before launch. */
const messages: Record<BotLanguage, Messages> = {
  en: {
    chooseDoctor: "*Book a visit*\n\nWhich doctor would you like to see?",
    replyNumber: (max) => `Please reply with a number from 1 to ${max}.`,
    dayPrompt: (doctor) => `*Choose a day*\n\n${doctor} is available on these days.\n\nTap a day, or reply with a number, _today_, _tomorrow_, or a date like 2026-12-31.`,
    noDays: (doctor) => `${doctor} has no open day coming up right now.\n\nReply *MENU* to start again.`,
    dayNotOpen: "That day is not open for booking.",
    askName: "*Patient details*\n\nWhat is the patient's full name?",
    nameAgain: "Please send the patient's full name.",
    askGender: "What is the patient's gender?",
    genders: ["Male", "Female", "Other"],
    askAge: "What is the patient's age (in years)?",
    ageAgain: "Please reply with an age from 0 to 120.",
    askGuardian: "A parent or guardian must book for a patient under 18.\n\nWhat is the parent or guardian's name?",
    guardianAgain: "Please send the parent or guardian's name.",
    consent: (clinic) =>
      `*Your consent*\n\n${clinic} will store the patient's name, phone, and age to manage the queue and send visit updates on WhatsApp.\n\nDo you agree?`,
    consentOptions: ["Yes, I agree", "No"],
    consentDeclined: "No problem. Nothing was saved.\n\nReply *MENU* whenever you want to book.",
    confirmed: "*Booking confirmed* ✅\n\nYour visit details and queue number are on the way in the next message.",
    tryAgain: (reason) => `${reason}\n\nReply *MENU* to try again.`,
    noActive: "You have no upcoming visit with us.",
    noActiveCancel: "You have no upcoming visit to cancel.",
    noActiveChange: "You have no upcoming visit to change.",
    visitTitle: "*Your visit*",
    queueShort: "Queue no.",
    visitsTitle: (count) => `*Your visits (${count})*`,
    visitCard: (v) => `Patient: ${v.patient}\nDoctor: ${v.doctor}\nDate: ${v.date}\nQueue no.: ${v.queueNo}\nStatus: ${v.status}`,
    statusLabel: (status) =>
      ({ booked: "Booked", arrived: "Checked in", in_room: "With the doctor", in_consultation: "With the doctor", done: "Done", no_show: "Missed", cancelled: "Cancelled" })[status] ??
      status,
    cancelled: (queueNo) => `*Visit cancelled*\n\nQueue no. ${queueNo} has been cancelled. We hope to see you another time.`,
    alreadyCancelled: (queueNo) => `Queue no. ${queueNo} is already cancelled. Nothing else was changed.`,
    cancelPick: (visits) => `*Cancel a visit*\n\nWhich visit should be cancelled? A cancelled visit cannot be brought back.\n\n${visits}`,
    cancelOption: (queueNo) => `Cancel queue no. ${queueNo}`,
    cancelKeep: "Keep my visit",
    cancelKept: "OK, nothing was cancelled. Your visit stays booked.",
    changePrompt: "*Change date*\n\nChoose a new day for your visit. Tap a day, or reply with a date like 2026-12-31.",
    changePick: (visits) => `*Change date*\n\nWhich visit would you like to move?\n\n${visits}`,
    moved: (date) => `*Visit moved* ✅\n\nYour visit is now on *${date}*. Your new queue number is on the way in the next message.`,
    rebookNone: "We could not find a recent missed visit.",
    noDoctors: (contact) => `No doctor is taking bookings right now. Please contact the clinic reception${contact}.`,
    paused: (clinic, contact) => `*${clinic}*\n\nWhatsApp booking is paused right now. Please contact the clinic reception${contact}.`,
    stopped:
      "*Reminders stopped*\n\nYou will no longer get recall and reminder offers from this clinic. Updates about visits you book will still come.",
    resumed: "*Reminders are back on* ✅",
    languageHint: "हिंदी के लिए HINDI लिखें · ગુજરાતી માટે GUJARATI લખો",
    textOnly:
      "Thank you, the clinic team can see your message.\n\nThis booking line reads text only. Please choose an option below, or call the clinic for anything else.",
    menuPrompt: (clinic) => `*${clinic}*\n\nHow can we help you today?`,
    menuButton: "Options",
    chooseButton: "Choose",
    footer: "Reply MENU any time",
    actions: {
      book: "Book a visit",
      status: "My visit",
      change: "Change date",
      cancel: "Cancel visit",
      location: "Clinic location",
      timings: "Clinic timings",
      fees: "Doctors & fees",
      help: "Talk to the clinic",
      start: "Start reminders",
    },
    actionHints: {
      book: "A new visit for anyone in the family",
      status: "Queue number and status",
      change: "Move a visit to another day",
      cancel: "Cancel a booked visit",
      location: "Address and map",
      timings: "When the clinic is open",
      fees: "Doctors and consultation fees",
      help: "A person at the desk will reply",
    },
    onWay: "*Thank you* 🙏\n\nThe clinic knows you are coming. Please show your queue number at the desk.",
    late: "*Thank you for letting us know*\n\nThe desk has been told you are running late. If your turn comes before you arrive, you will be called next when you reach.",
    help: "*Message sent to the clinic*\n\nA person at the desk will reply to you here soon. Please type your question below.",
    deskGotIt: "Thank you, the clinic has your message. A person at the desk will reply here.\n\nReply *MENU* to book or check your visit.",
    bookedCard: (v) =>
      `*Booking confirmed* ✅\n\nPatient: ${v.patient}\nDoctor: ${v.doctor}\nDate: ${v.date}${v.time ? `\nTime: ${v.time}` : ""}\nQueue no.: ${v.queueNo}\n\nLive queue:\n${v.link}\n\nPlease arrive 10 minutes early.`,
    movedCard: (v) =>
      `*Visit moved* ✅\n\nPatient: ${v.patient}\nDoctor: ${v.doctor}\nNew date: ${v.date}${v.time ? `\nTime: ${v.time}` : ""}\nNew queue no.: ${v.queueNo}\n\nLive queue:\n${v.link}`,
    followUpNone: "We could not find your last visit, so please choose the doctor.",
    withDoctorNow: "You are with the doctor right now, so this visit cannot be moved. Please speak to the desk.",
    withDoctorNowCancel: "You are with the doctor right now, so this visit cannot be cancelled. Please speak to the desk.",
    sameDay: (date) => `Your visit is already on ${date}. Please choose a different day.`,
    alreadyThatDay: "This patient already has a visit with this doctor on that day. Please choose a different day.",
    slotDropped: "Your earlier time is taken on the new day, so you will be seen in queue order.",
    confirmedComing: "*Thank you for confirming* ✅\n\nWe will see you at your visit. Please show your queue number at the desk.",
  },
  hi: {
    chooseDoctor: "*विज़िट बुक करें*\n\nआप किस डॉक्टर से मिलना चाहते हैं?",
    replyNumber: (max) => `कृपया 1 से ${max} के बीच नंबर भेजें।`,
    dayPrompt: (doctor) => `*दिन चुनें*\n\n${doctor} इन दिनों उपलब्ध हैं।\n\nदिन पर टैप करें, या नंबर, आज, कल या 2026-12-31 जैसी तारीख भेजें।`,
    noDays: (doctor) => `${doctor} अभी किसी आने वाले दिन उपलब्ध नहीं हैं।\n\nदोबारा शुरू करने के लिए *MENU* भेजें।`,
    dayNotOpen: "उस दिन बुकिंग उपलब्ध नहीं है।",
    askName: "*मरीज़ की जानकारी*\n\nमरीज़ का पूरा नाम क्या है?",
    nameAgain: "कृपया मरीज़ का पूरा नाम भेजें।",
    askGender: "मरीज़ का लिंग क्या है?",
    genders: ["पुरुष", "महिला", "अन्य"],
    askAge: "मरीज़ की उम्र (साल में) क्या है?",
    ageAgain: "कृपया 0 से 120 के बीच उम्र भेजें।",
    askGuardian: "18 साल से कम उम्र के मरीज़ की बुकिंग माता-पिता या अभिभावक को करनी होगी।\n\nउनका नाम क्या है?",
    guardianAgain: "कृपया अभिभावक का नाम भेजें।",
    consent: (clinic) =>
      `*आपकी सहमति*\n\n${clinic} कतार संभालने और WhatsApp पर विज़िट के संदेश भेजने के लिए मरीज़ का नाम, फ़ोन और उम्र सुरक्षित रखेगा।\n\nक्या आप सहमत हैं?`,
    consentOptions: ["हाँ, सहमत हूँ", "नहीं"],
    consentDeclined: "कोई बात नहीं। कुछ भी सेव नहीं हुआ।\n\nबुकिंग के लिए कभी भी *MENU* भेजें।",
    confirmed: "*बुकिंग पक्की हो गई* ✅\n\nआपकी विज़िट की जानकारी और कतार नंबर अगले संदेश में आ रहे हैं।",
    tryAgain: (reason) => `${reason}\n\nदोबारा कोशिश के लिए *MENU* भेजें।`,
    noActive: "आपकी कोई आने वाली विज़िट नहीं है।",
    noActiveCancel: "रद्द करने के लिए कोई आने वाली विज़िट नहीं है।",
    noActiveChange: "बदलने के लिए कोई आने वाली विज़िट नहीं है।",
    visitTitle: "*आपकी विज़िट*",
    queueShort: "कतार नं.",
    visitsTitle: (count) => `*आपकी विज़िट (${count})*`,
    visitCard: (v) => `मरीज़: ${v.patient}\nडॉक्टर: ${v.doctor}\nतारीख: ${v.date}\nकतार नंबर: ${v.queueNo}\nस्थिति: ${v.status}`,
    statusLabel: (status) =>
      ({ booked: "बुक", arrived: "पहुँच गए", in_room: "डॉक्टर के पास", in_consultation: "डॉक्टर के पास", done: "पूरी", no_show: "छूट गई", cancelled: "रद्द" })[status] ?? status,
    cancelled: (queueNo) => `*विज़िट रद्द हो गई*\n\nकतार नंबर ${queueNo} रद्द कर दिया गया है।`,
    alreadyCancelled: (queueNo) => `कतार नंबर ${queueNo} पहले ही रद्द हो चुका है। और कुछ नहीं बदला।`,
    cancelPick: (visits) => `*विज़िट रद्द करें*\n\nकौन-सी विज़िट रद्द करनी है? रद्द विज़िट वापस नहीं मिलती।\n\n${visits}`,
    cancelOption: (queueNo) => `कतार नं. ${queueNo} रद्द करें`,
    cancelKeep: "विज़िट रहने दें",
    cancelKept: "ठीक है, कुछ रद्द नहीं हुआ। आपकी विज़िट बुक है।",
    changePrompt: "*तारीख बदलें*\n\nअपनी विज़िट के लिए नया दिन चुनें। दिन पर टैप करें या 2026-12-31 जैसी तारीख भेजें।",
    changePick: (visits) => `*तारीख बदलें*\n\nकौन-सी विज़िट बदलनी है?\n\n${visits}`,
    moved: (date) => `*विज़िट बदल गई* ✅\n\nआपकी विज़िट अब *${date}* को है। नया कतार नंबर अगले संदेश में आ रहा है।`,
    rebookNone: "हाल की कोई छूटी हुई विज़िट नहीं मिली।",
    noDoctors: (contact) => `अभी बुकिंग के लिए कोई डॉक्टर उपलब्ध नहीं है। कृपया क्लिनिक रिसेप्शन से संपर्क करें${contact}।`,
    paused: (clinic, contact) => `*${clinic}*\n\nWhatsApp बुकिंग अभी बंद है। कृपया क्लिनिक रिसेप्शन से संपर्क करें${contact}।`,
    stopped: "*रिमाइंडर बंद*\n\nअब आपको इस क्लिनिक से रिकॉल और रिमाइंडर ऑफ़र नहीं मिलेंगे। बुक की गई विज़िट के संदेश आते रहेंगे।",
    resumed: "*रिमाइंडर फिर से चालू* ✅",
    languageHint: "For English send ENGLISH · ગુજરાતી માટે GUJARATI લખો",
    textOnly: "धन्यवाद, क्लिनिक आपका संदेश देख सकता है।\n\nयह बुकिंग लाइन सिर्फ़ टेक्स्ट पढ़ती है। नीचे कोई विकल्प चुनें, या बाकी बातों के लिए क्लिनिक को कॉल करें।",
    menuPrompt: (clinic) => `*${clinic}*\n\nहम आपकी क्या मदद कर सकते हैं?`,
    menuButton: "विकल्प",
    chooseButton: "चुनें",
    footer: "कभी भी MENU भेजें",
    actions: {
      book: "विज़िट बुक करें",
      status: "मेरी विज़िट",
      change: "तारीख बदलें",
      cancel: "विज़िट रद्द करें",
      location: "क्लिनिक का पता",
      timings: "क्लिनिक का समय",
      fees: "डॉक्टर और फ़ीस",
      help: "क्लिनिक से बात करें",
      start: "रिमाइंडर चालू करें",
    },
    actionHints: {
      book: "परिवार में किसी के लिए नई विज़िट",
      status: "कतार नंबर और स्थिति",
      change: "विज़िट दूसरे दिन करें",
      cancel: "बुक की गई विज़िट रद्द करें",
      location: "पता और मैप",
      timings: "क्लिनिक कब खुला है",
      fees: "डॉक्टर और कंसल्टेशन फ़ीस",
      help: "डेस्क से कोई जवाब देगा",
    },
    onWay: "*धन्यवाद* 🙏\n\nक्लिनिक को पता है कि आप आ रहे हैं। डेस्क पर अपना कतार नंबर बताएँ।",
    late: "*बताने के लिए धन्यवाद*\n\nडेस्क को बता दिया गया है कि आपको देर हो रही है। आपकी बारी निकल जाए तो पहुँचने पर आपको अगला बुलाया जाएगा।",
    help: "*संदेश क्लिनिक को भेज दिया गया*\n\nडेस्क से कोई जल्दी ही यहीं जवाब देगा। अपना सवाल नीचे लिखें।",
    deskGotIt: "धन्यवाद, आपका संदेश क्लिनिक तक पहुँच गया है। डेस्क से कोई यहीं जवाब देगा।\n\nबुकिंग या विज़िट देखने के लिए *MENU* भेजें।",
    bookedCard: (v) =>
      `*बुकिंग पक्की हो गई* ✅\n\nमरीज़: ${v.patient}\nडॉक्टर: ${v.doctor}\nतारीख: ${v.date}${v.time ? `\nसमय: ${v.time}` : ""}\nकतार नंबर: ${v.queueNo}\n\nलाइव कतार:\n${v.link}\n\nकृपया 10 मिनट पहले पहुँचें।`,
    movedCard: (v) =>
      `*विज़िट बदल गई* ✅\n\nमरीज़: ${v.patient}\nडॉक्टर: ${v.doctor}\nनई तारीख: ${v.date}${v.time ? `\nसमय: ${v.time}` : ""}\nनया कतार नंबर: ${v.queueNo}\n\nलाइव कतार:\n${v.link}`,
    followUpNone: "आपकी पिछली विज़िट नहीं मिली, कृपया डॉक्टर चुनें।",
    withDoctorNow: "आप अभी डॉक्टर के पास हैं, इसलिए यह विज़िट नहीं बदली जा सकती। कृपया डेस्क से बात करें।",
    withDoctorNowCancel: "आप अभी डॉक्टर के पास हैं, इसलिए यह विज़िट रद्द नहीं की जा सकती। कृपया डेस्क से बात करें।",
    sameDay: (date) => `आपकी विज़िट पहले से ${date} को है। कृपया दूसरा दिन चुनें।`,
    alreadyThatDay: "इस मरीज़ की उस दिन इसी डॉक्टर के साथ पहले से विज़िट है। कृपया दूसरा दिन चुनें।",
    slotDropped: "नए दिन पर आपका पुराना समय खाली नहीं है, इसलिए आपको कतार के क्रम में देखा जाएगा।",
    confirmedComing: "*पुष्टि के लिए धन्यवाद* ✅\n\nविज़िट पर मिलते हैं। डेस्क पर अपना कतार नंबर बताएँ।",
  },
  gu: {
    chooseDoctor: "*મુલાકાત બુક કરો*\n\nતમે કયા ડૉક્ટરને મળવા માંગો છો?",
    replyNumber: (max) => `કૃપા કરીને 1 થી ${max} વચ્ચેનો નંબર મોકલો.`,
    dayPrompt: (doctor) => `*દિવસ પસંદ કરો*\n\n${doctor} આ દિવસોમાં ઉપલબ્ધ છે.\n\nદિવસ પર ટૅપ કરો, અથવા નંબર, આજે, કાલે અથવા 2026-12-31 જેવી તારીખ મોકલો.`,
    noDays: (doctor) => `${doctor} હમણાં કોઈ આવતા દિવસે ઉપલબ્ધ નથી.\n\nફરી શરૂ કરવા *MENU* મોકલો.`,
    dayNotOpen: "તે દિવસે બુકિંગ ઉપલબ્ધ નથી.",
    askName: "*દર્દીની વિગત*\n\nદર્દીનું પૂરું નામ શું છે?",
    nameAgain: "કૃપા કરીને દર્દીનું પૂરું નામ મોકલો.",
    askGender: "દર્દીની જાતિ શું છે?",
    genders: ["પુરુષ", "સ્ત્રી", "અન્ય"],
    askAge: "દર્દીની ઉંમર (વર્ષમાં) કેટલી છે?",
    ageAgain: "કૃપા કરીને 0 થી 120 વચ્ચેની ઉંમર મોકલો.",
    askGuardian: "18 વર્ષથી નાના દર્દીનું બુકિંગ માતા-પિતા અથવા વાલીએ કરવું પડશે.\n\nતેમનું નામ શું છે?",
    guardianAgain: "કૃપા કરીને વાલીનું નામ મોકલો.",
    consent: (clinic) =>
      `*તમારી સંમતિ*\n\n${clinic} કતાર સંભાળવા અને WhatsApp પર મુલાકાતના સંદેશા મોકલવા માટે દર્દીનું નામ, ફોન અને ઉંમર સાચવશે.\n\nશું તમે સંમત છો?`,
    consentOptions: ["હા, સંમત છું", "ના"],
    consentDeclined: "કોઈ વાંધો નહીં. કંઈ સાચવ્યું નથી.\n\nબુકિંગ માટે ક્યારેય પણ *MENU* મોકલો.",
    confirmed: "*બુકિંગ પાકું થયું* ✅\n\nતમારી મુલાકાતની વિગત અને કતાર નંબર આગલા સંદેશમાં આવી રહ્યા છે.",
    tryAgain: (reason) => `${reason}\n\nફરી પ્રયાસ માટે *MENU* મોકલો.`,
    noActive: "તમારી કોઈ આવનારી મુલાકાત નથી.",
    noActiveCancel: "રદ કરવા માટે કોઈ આવનારી મુલાકાત નથી.",
    noActiveChange: "બદલવા માટે કોઈ આવનારી મુલાકાત નથી.",
    visitTitle: "*તમારી મુલાકાત*",
    queueShort: "કતાર નં.",
    visitsTitle: (count) => `*તમારી મુલાકાતો (${count})*`,
    visitCard: (v) => `દર્દી: ${v.patient}\nડૉક્ટર: ${v.doctor}\nતારીખ: ${v.date}\nકતાર નંબર: ${v.queueNo}\nસ્થિતિ: ${v.status}`,
    statusLabel: (status) =>
      ({ booked: "બુક", arrived: "આવી ગયા", in_room: "ડૉક્ટર પાસે", in_consultation: "ડૉક્ટર પાસે", done: "પૂરી", no_show: "ચૂકી ગયા", cancelled: "રદ" })[status] ?? status,
    cancelled: (queueNo) => `*મુલાકાત રદ થઈ*\n\nકતાર નંબર ${queueNo} રદ કરવામાં આવ્યો છે.`,
    alreadyCancelled: (queueNo) => `કતાર નંબર ${queueNo} પહેલેથી રદ છે. બીજું કંઈ બદલાયું નથી.`,
    cancelPick: (visits) => `*મુલાકાત રદ કરો*\n\nકઈ મુલાકાત રદ કરવી છે? રદ થયેલી મુલાકાત પાછી મળતી નથી.\n\n${visits}`,
    cancelOption: (queueNo) => `કતાર નં. ${queueNo} રદ કરો`,
    cancelKeep: "મુલાકાત રહેવા દો",
    cancelKept: "બરાબર, કંઈ રદ થયું નથી. તમારી મુલાકાત બુક છે.",
    changePrompt: "*તારીખ બદલો*\n\nતમારી મુલાકાત માટે નવો દિવસ પસંદ કરો. દિવસ પર ટૅપ કરો અથવા 2026-12-31 જેવી તારીખ મોકલો.",
    changePick: (visits) => `*તારીખ બદલો*\n\nકઈ મુલાકાત બદલવી છે?\n\n${visits}`,
    moved: (date) => `*મુલાકાત ખસેડાઈ* ✅\n\nતમારી મુલાકાત હવે *${date}* ના રોજ છે. નવો કતાર નંબર આગલા સંદેશમાં આવી રહ્યો છે.`,
    rebookNone: "તાજેતરની કોઈ ચૂકી ગયેલી મુલાકાત મળી નથી.",
    noDoctors: (contact) => `હમણાં બુકિંગ માટે કોઈ ડૉક્ટર ઉપલબ્ધ નથી. કૃપા કરીને ક્લિનિક રિસેપ્શનનો સંપર્ક કરો${contact}.`,
    paused: (clinic, contact) => `*${clinic}*\n\nWhatsApp બુકિંગ હમણાં બંધ છે. કૃપા કરીને ક્લિનિક રિસેપ્શનનો સંપર્ક કરો${contact}.`,
    stopped: "*રિમાઇન્ડર બંધ*\n\nહવે તમને આ ક્લિનિક તરફથી રિકૉલ અને રિમાઇન્ડર ઑફર મળશે નહીં. બુક કરેલી મુલાકાતના સંદેશા આવતા રહેશે.",
    resumed: "*રિમાઇન્ડર ફરી ચાલુ* ✅",
    languageHint: "For English send ENGLISH · हिंदी के लिए HINDI लिखें",
    textOnly: "આભાર, ક્લિનિક તમારો સંદેશ જોઈ શકે છે.\n\nઆ બુકિંગ લાઇન ફક્ત ટેક્સ્ટ વાંચે છે. નીચે કોઈ વિકલ્પ પસંદ કરો, અથવા બીજી વાત માટે ક્લિનિકને કૉલ કરો.",
    menuPrompt: (clinic) => `*${clinic}*\n\nઅમે તમારી શું મદદ કરી શકીએ?`,
    menuButton: "વિકલ્પો",
    chooseButton: "પસંદ કરો",
    footer: "ક્યારેય પણ MENU મોકલો",
    actions: {
      book: "મુલાકાત બુક કરો",
      status: "મારી મુલાકાત",
      change: "તારીખ બદલો",
      cancel: "મુલાકાત રદ કરો",
      location: "ક્લિનિકનું સરનામું",
      timings: "ક્લિનિકનો સમય",
      fees: "ડૉક્ટર અને ફી",
      help: "ક્લિનિક સાથે વાત",
      start: "રિમાઇન્ડર ચાલુ કરો",
    },
    actionHints: {
      book: "પરિવારમાં કોઈ માટે નવી મુલાકાત",
      status: "કતાર નંબર અને સ્થિતિ",
      change: "મુલાકાત બીજા દિવસે કરો",
      cancel: "બુક કરેલી મુલાકાત રદ કરો",
      location: "સરનામું અને મૅપ",
      timings: "ક્લિનિક ક્યારે ખુલ્લું છે",
      fees: "ડૉક્ટર અને કન્સલ્ટેશન ફી",
      help: "ડેસ્ક પરથી કોઈ જવાબ આપશે",
    },
    onWay: "*આભાર* 🙏\n\nક્લિનિકને ખબર છે કે તમે આવી રહ્યા છો. ડેસ્ક પર તમારો કતાર નંબર બતાવો.",
    late: "*જણાવવા બદલ આભાર*\n\nડેસ્કને જણાવ્યું છે કે તમને મોડું થાય છે. તમારો વારો નીકળી જાય તો પહોંચતા જ તમને આગળ બોલાવાશે.",
    help: "*સંદેશ ક્લિનિકને મોકલ્યો*\n\nડેસ્ક પરથી કોઈ જલ્દી અહીં જવાબ આપશે. તમારો પ્રશ્ન નીચે લખો.",
    deskGotIt: "આભાર, તમારો સંદેશ ક્લિનિકને મળી ગયો છે. ડેસ્ક પરથી કોઈ અહીં જવાબ આપશે.\n\nબુકિંગ કે મુલાકાત જોવા *MENU* મોકલો.",
    bookedCard: (v) =>
      `*બુકિંગ પાકું થયું* ✅\n\nદર્દી: ${v.patient}\nડૉક્ટર: ${v.doctor}\nતારીખ: ${v.date}${v.time ? `\nસમય: ${v.time}` : ""}\nકતાર નંબર: ${v.queueNo}\n\nલાઇવ કતાર:\n${v.link}\n\nકૃપા કરીને 10 મિનિટ વહેલા આવો.`,
    movedCard: (v) =>
      `*મુલાકાત ખસેડાઈ* ✅\n\nદર્દી: ${v.patient}\nડૉક્ટર: ${v.doctor}\nનવી તારીખ: ${v.date}${v.time ? `\nસમય: ${v.time}` : ""}\nનવો કતાર નંબર: ${v.queueNo}\n\nલાઇવ કતાર:\n${v.link}`,
    followUpNone: "તમારી છેલ્લી મુલાકાત મળી નથી, કૃપા કરીને ડૉક્ટર પસંદ કરો.",
    withDoctorNow: "તમે હમણાં ડૉક્ટર પાસે છો, તેથી આ મુલાકાત બદલી શકાતી નથી. કૃપા કરીને ડેસ્ક સાથે વાત કરો.",
    withDoctorNowCancel: "તમે હમણાં ડૉક્ટર પાસે છો, તેથી આ મુલાકાત રદ કરી શકાતી નથી. કૃપા કરીને ડેસ્ક સાથે વાત કરો.",
    sameDay: (date) => `તમારી મુલાકાત પહેલેથી ${date} ના રોજ છે. કૃપા કરીને બીજો દિવસ પસંદ કરો.`,
    alreadyThatDay: "આ દર્દીની તે દિવસે આ જ ડૉક્ટર સાથે પહેલેથી મુલાકાત છે. કૃપા કરીને બીજો દિવસ પસંદ કરો.",
    slotDropped: "નવા દિવસે તમારો જૂનો સમય ખાલી નથી, તેથી તમને કતારના ક્રમમાં જોવામાં આવશે.",
    confirmedComing: "*પુષ્ટિ બદલ આભાર* ✅\n\nમુલાકાતમાં મળીએ. ડેસ્ક પર તમારો કતાર નંબર બતાવો.",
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

export type BotKeyword =
  | "menu"
  | "status"
  | "cancel"
  | "change"
  | "rebook"
  | "stop"
  | "start"
  | "book"
  | "followup"
  | "onway"
  | "late"
  | "help"
  | "location"
  | "timings"
  | "fees"
  | "rate_great"
  | "rate_good"
  | "rate_bad"
  | "language";

const KEYWORD_NAMES = new Set<string>([
  "menu", "status", "cancel", "change", "rebook", "stop", "start", "book", "followup", "onway", "late", "help",
  "location", "timings", "fees", "rate_great", "rate_good", "rate_bad", "language",
]);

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
  "start reminders": "start",
  hi: "menu",
  hello: "menu",
  "my visit": "status",
  "clinic timings": "timings",
  "doctors & fees": "fees",
  "talk to the clinic": "help",
  lang: "language",
  bhasha: "language",
  "भाषा": "language",
  "ભાષા": "language",
  "change language": "language",
};

/**
 * A typed keyword, a tapped template button (its English label), or a tapped bot button (its
 * `kw:` id, which the webhook turns into the bare keyword name).
 */
export function botKeyword(text: string): BotKeyword | null {
  const word = text.trim().toLowerCase();
  if (KEYWORD_NAMES.has(word)) return word as BotKeyword;
  return KEYWORDS[word] ?? (TEMPLATE_BUTTON_KEYWORDS[word] as BotKeyword | undefined) ?? null;
}

const CONSENT_WORDS = new Set(["yes", "y", "agree", "i agree", "haan", "han", "ha", "ji", "हाँ", "हां", "जी", "હા", "1"]);

export function isConsent(text: string): boolean {
  const word = text.trim().toLowerCase().replace(/^1[.)]\s*/, "").replace(/[.!।\s]+$/, "");
  // A tapped "1. Yes, I agree" arrives as its title; its first word is the answer.
  return CONSENT_WORDS.has(word) || CONSENT_WORDS.has(word.split(/[\s,]+/)[0] ?? "");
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
