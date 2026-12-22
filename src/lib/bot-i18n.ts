import { TEMPLATE_BUTTON_KEYWORDS } from "../whatsapp/template-catalog.ts";

/** Patients choose English or Hindi. */
export type BotLanguage = "en" | "hi";

/** A visit as the bot shows it: one card per visit, the same layout as the template messages. */
export type VisitCard = { patient: string; doctor: string; date: string; queueNo: number; status: string };

type Messages = {
  chooseDoctor: string;
  dayPrompt: (doctor: string) => string;
  noDays: (doctor: string) => string;
  dayNotOpen: string;
  /** The doctor the patient chose stopped taking bookings after the list was sent. */
  doctorNotNow: (doctor: string) => string;
  /** How to type a date, shown under every day list. */
  dateHint: string;
  /** A list row that shows the next doctors, when a clinic has more than one list holds. */
  moreDoctors: string;
  /** A list row that leaves a booking half-way. */
  stopBooking: string;
  /** A list row that leaves a date change with the visit where it was. */
  keepDate: string;
  bookingStopped: string;
  changeStopped: (date: string) => string;
  /** Under the first question of a booking. */
  stopHint: string;
  /** The booking page, where a patient picks an exact time; the confirmation still comes here. */
  pickTimeOnline: (link: string) => string;
  /** A lab: tests, home or lab, and a time are picked on its booking page. */
  labBookOnline: (lab: string, link: string) => string;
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
  /** The last question before a visit is cancelled. */
  cancelConfirm: (visit: string) => string;
  cancelYes: string;
  /** The visit being moved, then the days to move it to. */
  changePrompt: (visit: string) => string;
  changePick: (visits: string) => string;
  /** Before changing a date: the old visit is cancelled first, then a new one is booked. */
  changeConfirm: (visit: string) => string;
  changeYes: string;
  /** The old visit is cancelled; the patient books the new day from the link or in the chat. */
  changeCancelled: (visit: string, link: string) => string;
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
  /** A reply the current question could not use; the question follows again. */
  notUnderstood: string;
  /** Headings and labels of the clinic's address, timings, fees and doctors. */
  info: {
    location: string; address: string; directions: string; emergency: string;
    timings: string; closed: string; open24: string; closedOn: string; askReception: (phone: string) => string;
    fees: string; doctors: string; qualification: string; consultation: string; followUp: string; askClinic: string; payment: string;
    noDoctors: string; experience: (years: number) => string; room: string; fee: string;
    facilities: string;
    days: string[];
  };
  /** What is about to be booked, shown above the consent question so a mistake is caught in time. */
  review: (v: { patient: string; age: number; doctor: string; date: string }) => string;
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
  /** The patient says they are at the clinic: no more queue messages until the visit is done. */
  atClinic: (names: string) => string;
  notToday: string;
  late: string;
  help: string;
  /** The first message after "Talk to the clinic": it reached a person. */
  deskGotIt: string;
  /** The same two, and the menu line, for a clinic whose desk cannot type in the chat: never promise a reply here. */
  helpNoReply: (phone: string | null) => string;
  deskGotItNoReply: (phone: string | null) => string;
  helpHintNoReply: string;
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
  /** Change date or time: what to change, then the free times. */
  rescheduleAsk: (visit: string, time: string | null) => string;
  sameDayTime: string;
  anotherDay: string;
  anyTimeQueue: string;
  timePrompt: (day: string, current: string | null) => string;
  dayTimePrompt: (day: string) => string;
  timeHint: string;
  noOtherTime: (day: string) => string;
  timeChanged: (visit: ChatVisit) => string;
  checkedInTime: string;
  pickFromList: string;
  slotTakenNow: string;
  slotNotOffered: string;
  changeLink: (visit: string, time: string | null, link: string) => string;
  futureOnly: string;
};

export type ChatVisit = { patient: string; doctor: string; date: string; time: string | null; queueNo: number; link: string; was?: string | null };

/** Translated by hand from the English. Ask a native speaker to read the consent line before launch. */
const messages: Record<BotLanguage, Messages> = {
  en: {
    chooseDoctor: "*Book a visit*\n\nWhich doctor would you like to see?",
    dayPrompt: (doctor) => `*Choose a day*\n\n${doctor} is available on these days. Tap a day below.`,
    noDays: (doctor) => `${doctor} has no open day coming up right now.\n\nReply *MENU* to start again.`,
    doctorNotNow: (doctor) => `${doctor} is not taking bookings right now. Please choose another doctor.`,
    dayNotOpen: "That day is not open for booking. Please choose another day.",
    dateHint: "Or type a date, like *20/11*, *20 Nov*, *today* or *tomorrow*.",
    moreDoctors: "➜ More doctors",
    stopBooking: "✖ Stop booking",
    keepDate: "✖ Keep current date",
    bookingStopped: "OK, the booking is stopped. Nothing was saved.",
    changeStopped: (date) => `OK, nothing was changed. Your visit stays on *${date}*.`,
    stopHint: "_To stop booking, reply CANCEL._",
    labBookOnline: (lab, link) => `*Book tests at ${lab}* 🧪\n\nChoose your tests, at the lab or *home sample collection*, and a time here:\n${link}\n\nYour confirmation, with the price and how to prepare, comes here on WhatsApp.`,
    pickTimeOnline: (link) => `📅 *Or book online here, with a fixed time if you like:*\n${link}`,
    askName: "*Patient details*\n\nWhat is the patient's full name?\n\n_To stop booking, reply CANCEL._",
    nameAgain: "Please send the patient's full name.",
    askGender: "What is the patient's gender?",
    genders: ["Male", "Female", "Other"],
    askAge: "What is the patient's age (in years)?",
    ageAgain: "Please send the age as a number, like *34*. For a baby under 1 year, send *0*.",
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
    cancelConfirm: (visit) => `*Cancel this visit?*\n\n${visit}\n\nA cancelled visit cannot be brought back.`,
    cancelYes: "Yes, cancel it",
    changePrompt: (visit) => `*Choose a new day*\n\nMoving: ${visit}\n\nTap a day below. You choose the time next.`,
    changePick: (visits) => `*Change date*\n\nWhich visit would you like to change?\n\n${visits}`,
    changeConfirm: (visit) =>
      `*Change date*\n\n${visit}\n\nTo change the date, this visit is cancelled first so its place is free. Then you book your new day from a link we send you.\n\nGo ahead?`,
    changeYes: "Yes, change date",
    changeCancelled: (visit, link) =>
      `*Old visit cancelled* ✅\n\n${visit}\n\nIts place is now free. Book your new day and time here:\n${link}\n\nOr tap *Book a visit* to book in this chat.`,
    moved: (date) => `*Visit moved* ✅\n\nYour visit is now on *${date}*. Your new queue number is on the way in the next message.`,
    rebookNone: "We could not find a recent missed visit.",
    noDoctors: (contact) => `No doctor is taking bookings right now. Please contact the clinic reception${contact}.`,
    paused: (clinic, contact) => `*${clinic}*\n\nWhatsApp booking is paused right now. Please contact the clinic reception${contact}.`,
    stopped:
      "*Reminders stopped*\n\nYou will no longer get recall and reminder offers from this clinic. Updates about visits you book will still come.",
    resumed: "*Reminders are back on* ✅",
    languageHint: "हिंदी के लिए HINDI लिखें",
    textOnly:
      "Thank you, the clinic team can see your message.\n\nThis booking line reads text only. Please choose an option below, or call the clinic for anything else.",
    menuPrompt: (clinic) => `Welcome to *${clinic}* 🙏\n\nHow can we help you today?`,
    info: {
      location: "Location", address: "Address", directions: "Directions", emergency: "Emergency phone",
      timings: "Timings", closed: "Closed", open24: "Open 24 hours", closedOn: "Closed on:",
      askReception: (phone) => `Please check with the clinic reception${phone ? ` at ${phone}` : ""}.`,
      fees: "Doctors & fees", doctors: "Doctors", qualification: "Qualification", consultation: "Consultation", followUp: "Follow-up",
      askClinic: "please ask the clinic", payment: "Payment at the desk: cash, UPI, or QR.",
      noDoctors: "Please contact the clinic reception for details.", experience: (years) => `${years}+ years exp`, room: "OPD Room", fee: "Fee",
      facilities: "Facilities",
      days: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
    },
    notUnderstood: "Sorry, we could not understand that.",
    review: (v) => `*Please check*\n\nPatient: ${v.patient}, ${v.age === 0 ? "under 1 year" : v.age === 1 ? "1 year" : `${v.age} years`}\nDoctor: ${v.doctor}\nDate: ${v.date}\n\n_To correct something, reply BACK._`,
    menuButton: "Options",
    chooseButton: "Choose",
    footer: "Reply MENU any time",
    actions: {
      book: "Book a visit",
      status: "My visit",
      change: "Change date or time",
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
      change: "Another day or time for a visit",
      cancel: "Cancel a booked visit",
      location: "Address and map",
      timings: "When the clinic is open",
      fees: "Doctors and consultation fees",
      help: "A person at the desk will reply",
    },
    onWay: "*Thank you* 🙏\n\nThe clinic knows you are coming. Please show your queue number at the desk.",
    atClinic: (names) => `*Thank you* 🙏\n\n${names}: marked as at the clinic. Please wait in the waiting room; you will be called in.\n\nWe will not send more queue messages now. The prescription and bill come here after the visit.`,
    notToday: "You have no visit booked for today at this clinic.",
    late: "*Thank you for letting us know*\n\nThe desk has been told you are running late. If you reach after your booked time or turn, check in at the desk and you join the line from then. Coming much later? Ask the desk for a new time.",
    help: "*Message sent to the clinic*\n\nA person at the desk will reply to you here soon. Please type your question below.",
    deskGotIt: "Thank you, the clinic has your message. A person at the desk will reply here.\n\nReply *MENU* to book or check your visit.",
    helpNoReply: (phone) => `*Your message goes to the clinic*\n\nPlease type it below. The clinic can read it, but does not reply in this chat.${phone ? ` For an answer, call ${phone}.` : " For an answer, please call the clinic."}`,
    deskGotItNoReply: (phone) => `Thank you, the clinic has your message. ${phone ? `For an answer, call ${phone}.` : "For an answer, please call the clinic."}\n\nReply *MENU* to book or check your visit.`,
    helpHintNoReply: "Leave a message for the clinic",
    bookedCard: (v) =>
      `*Booking confirmed* ✅\n\nPatient: ${v.patient}\nDoctor: ${v.doctor}\nDate: ${v.date}${v.time ? `\nTime: ${v.time}` : ""}\nQueue no.: ${v.queueNo}\n\nLive queue:\n${v.link}\n\nPlease arrive 10 minutes early.`,
    movedCard: (v) =>
      `*Visit moved* ✅\n\nPatient: ${v.patient}\nDoctor: ${v.doctor}${v.was ? `\nEarlier date: ${v.was}` : ""}\nNew date: ${v.date}${v.time ? `\nTime: ${v.time}` : ""}\nNew queue no.: ${v.queueNo}\n\nLive queue:\n${v.link}`,
    followUpNone: "We could not find your last visit, so please choose the doctor.",
    withDoctorNow: "You are with the doctor right now, so this visit cannot be moved. Please speak to the desk.",
    withDoctorNowCancel: "You are with the doctor right now, so this visit cannot be cancelled. Please speak to the desk.",
    sameDay: (date) => `Your visit is already on ${date}. Please choose a different day.`,
    alreadyThatDay: "This patient already has a visit with this doctor on that day. Please choose a different day.",
    slotDropped: "Your earlier time is taken on the new day, so you will be seen in queue order.",
    confirmedComing: "*Thank you for confirming* ✅\n\nWe will see you at your visit. Please show your queue number at the desk.",
    rescheduleAsk: (visit, time) =>
      `*Change date or time*\n\n${visit}\nTime: ${time ?? "in queue order"}\n\nWhat would you like to change? Your visit stays booked until you pick the new one.`,
    sameDayTime: "Other time, same day",
    anotherDay: "Another day",
    anyTimeQueue: "Any time (join queue)",
    timePrompt: (day, current) => `*Choose a new time*\n\n${day} · now ${current ?? "in queue order"}\n\nThese times are free. Your queue number stays the same.`,
    dayTimePrompt: (day) => `*Choose a time on ${day}*\n\nThese times are free. Or join the queue and come any time.`,
    timeHint: "Or type a time, like *11:30* or *5 pm*.",
    noOtherTime: (day) => `No other time is free on ${day}. You can pick another day, or keep your visit as it is.`,
    timeChanged: (v) =>
      `*Time changed* ✅\n\nPatient: ${v.patient}\nDoctor: ${v.doctor}\nDate: ${v.date}\nNew time: ${v.time ?? "in queue order"}${v.was ? `\nEarlier time: ${v.was}` : ""}\nQueue number: ${v.queueNo} (same as before)\n\nLive queue:\n${v.link}`,
    checkedInTime: "You are already checked in at the clinic, so the time cannot be changed here. Please ask the desk.",
    pickFromList: "Please tap one of the choices above, or type a time like 11:30.",
    slotTakenNow: "That time was just taken by someone else. Please choose another time.",
    slotNotOffered: "That time is not free. Please choose one of the times above.",
    changeLink: (visit, time, link) =>
      `*Change date or time*\n\n${visit}\nTime: ${time ?? "in queue order"}\n\nPick your new day here, with a time or in queue order. Your visit stays booked until you confirm the new one:\n${link}`,
    futureOnly: "Please choose a day after today.",
  },
  hi: {
    chooseDoctor: "*विज़िट बुक करें*\n\nआप किस डॉक्टर से मिलना चाहते हैं?",
    dayPrompt: (doctor) => `*दिन चुनें*\n\n${doctor} इन दिनों उपलब्ध हैं। नीचे दिन पर टैप करें।`,
    noDays: (doctor) => `${doctor} अभी किसी आने वाले दिन उपलब्ध नहीं हैं।\n\nदोबारा शुरू करने के लिए *MENU* भेजें।`,
    doctorNotNow: (doctor) => `${doctor} अभी बुकिंग नहीं ले रहे हैं। कृपया दूसरा डॉक्टर चुनें।`,
    dayNotOpen: "उस दिन बुकिंग उपलब्ध नहीं है। कृपया दूसरा दिन चुनें।",
    dateHint: "या तारीख लिखें, जैसे *20/11*, *20 Nov*, *आज* या *कल*।",
    moreDoctors: "➜ और डॉक्टर",
    stopBooking: "✖ बुकिंग रोकें",
    keepDate: "✖ पुरानी तारीख रखें",
    bookingStopped: "ठीक है, बुकिंग रोक दी गई। कुछ भी सेव नहीं हुआ।",
    changeStopped: (date) => `ठीक है, कुछ नहीं बदला। आपकी विज़िट *${date}* को ही है।`,
    stopHint: "_बुकिंग रोकने के लिए CANCEL भेजें।_",
    labBookOnline: (lab, link) => `*${lab} में टेस्ट बुक करें* 🧪\n\nटेस्ट, लैब पर या *घर से सैंपल*, और समय यहाँ चुनें:\n${link}\n\nकीमत और तैयारी के साथ पुष्टि यहीं WhatsApp पर आएगी।`,
    pickTimeOnline: (link) => `📅 *या यहाँ ऑनलाइन बुक करें, चाहें तो तय समय के साथ:*\n${link}`,
    askName: "*मरीज़ की जानकारी*\n\nमरीज़ का पूरा नाम क्या है?\n\n_बुकिंग रोकने के लिए CANCEL भेजें।_",
    nameAgain: "कृपया मरीज़ का पूरा नाम भेजें।",
    askGender: "मरीज़ का लिंग क्या है?",
    genders: ["पुरुष", "महिला", "अन्य"],
    askAge: "मरीज़ की उम्र (साल में) क्या है?",
    ageAgain: "कृपया उम्र नंबर में भेजें, जैसे *34*। 1 साल से छोटे बच्चे के लिए *0* भेजें।",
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
    cancelConfirm: (visit) => `*क्या यह विज़िट रद्द करें?*\n\n${visit}\n\nरद्द की गई विज़िट वापस नहीं मिलती।`,
    cancelYes: "हाँ, रद्द करें",
    changePrompt: (visit) => `*नया दिन चुनें*\n\nबदल रहे हैं: ${visit}\n\nनीचे दिन पर टैप करें। समय अगले कदम में चुनें।`,
    changePick: (visits) => `*तारीख बदलें*\n\nकौन-सी विज़िट बदलनी है?\n\n${visits}`,
    changeConfirm: (visit) =>
      `*तारीख बदलें*\n\n${visit}\n\nतारीख बदलने के लिए पहले यह विज़िट रद्द होगी ताकि जगह खाली हो जाए। फिर हम जो लिंक भेजेंगे, उससे नया दिन और समय बुक करें।\n\nआगे बढ़ें?`,
    changeYes: "हाँ, तारीख बदलें",
    changeCancelled: (visit, link) =>
      `*पुरानी विज़िट रद्द हो गई* ✅\n\n${visit}\n\nजगह अब खाली है। नया दिन और समय यहाँ बुक करें:\n${link}\n\nया इसी चैट में बुक करने के लिए *विज़िट बुक करें* पर टैप करें।`,
    moved: (date) => `*विज़िट बदल गई* ✅\n\nआपकी विज़िट अब *${date}* को है। नया कतार नंबर अगले संदेश में आ रहा है।`,
    rebookNone: "हाल की कोई छूटी हुई विज़िट नहीं मिली।",
    noDoctors: (contact) => `अभी बुकिंग के लिए कोई डॉक्टर उपलब्ध नहीं है। कृपया क्लिनिक रिसेप्शन से संपर्क करें${contact}।`,
    paused: (clinic, contact) => `*${clinic}*\n\nWhatsApp बुकिंग अभी बंद है। कृपया क्लिनिक रिसेप्शन से संपर्क करें${contact}।`,
    stopped: "*रिमाइंडर बंद*\n\nअब आपको इस क्लिनिक से रिकॉल और रिमाइंडर ऑफ़र नहीं मिलेंगे। बुक की गई विज़िट के संदेश आते रहेंगे।",
    resumed: "*रिमाइंडर फिर से चालू* ✅",
    languageHint: "For English send ENGLISH",
    textOnly: "धन्यवाद, क्लिनिक आपका संदेश देख सकता है।\n\nयह बुकिंग लाइन सिर्फ़ टेक्स्ट पढ़ती है। नीचे कोई विकल्प चुनें, या बाकी बातों के लिए क्लिनिक को कॉल करें।",
    menuPrompt: (clinic) => `*${clinic}* में आपका स्वागत है 🙏\n\nहम आपकी क्या मदद कर सकते हैं?`,
    info: {
      location: "पता", address: "पता", directions: "रास्ता", emergency: "इमरजेंसी फ़ोन",
      timings: "समय", closed: "बंद", open24: "24 घंटे खुला", closedOn: "इन दिनों बंद:",
      askReception: (phone) => `कृपया क्लिनिक के रिसेप्शन से पूछ लें${phone ? `: ${phone}` : ""}।`,
      fees: "डॉक्टर और फ़ीस", doctors: "डॉक्टर", qualification: "योग्यता", consultation: "परामर्श फ़ीस", followUp: "फ़ॉलो-अप",
      askClinic: "कृपया क्लिनिक से पूछें", payment: "भुगतान डेस्क पर: नकद, UPI या QR।",
      noDoctors: "जानकारी के लिए कृपया क्लिनिक के रिसेप्शन से संपर्क करें।", experience: (years) => `${years}+ साल का अनुभव`, room: "OPD कमरा", fee: "फ़ीस",
      facilities: "सुविधाएँ",
      days: ["रवि", "सोम", "मंगल", "बुध", "गुरु", "शुक्र", "शनि"],
    },
    notUnderstood: "माफ़ कीजिए, हम यह समझ नहीं पाए।",
    review: (v) => `*कृपया जाँच लें*\n\nमरीज़: ${v.patient}, ${v.age === 0 ? "1 साल से कम" : `${v.age} साल`}\nडॉक्टर: ${v.doctor}\nतारीख: ${v.date}\n\n_कुछ सुधारना हो तो BACK भेजें।_`,
    menuButton: "विकल्प",
    chooseButton: "चुनें",
    footer: "कभी भी MENU भेजें",
    actions: {
      book: "विज़िट बुक करें",
      status: "मेरी विज़िट",
      change: "तारीख या समय बदलें",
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
      change: "विज़िट का दिन या समय बदलें",
      cancel: "बुक की गई विज़िट रद्द करें",
      location: "पता और मैप",
      timings: "क्लिनिक कब खुला है",
      fees: "डॉक्टर और कंसल्टेशन फ़ीस",
      help: "डेस्क से कोई जवाब देगा",
    },
    onWay: "*धन्यवाद* 🙏\n\nक्लिनिक को पता है कि आप आ रहे हैं। डेस्क पर अपना कतार नंबर बताएँ।",
    atClinic: (names) => `*धन्यवाद* 🙏\n\n${names}: क्लिनिक पर पहुँचने की जानकारी दर्ज हो गई। कृपया वेटिंग रूम में बैठें, आपको अंदर बुलाया जाएगा।\n\nअब कतार के और संदेश नहीं आएँगे। विज़िट के बाद पर्ची और बिल यहीं आएँगे।`,
    notToday: "इस क्लिनिक में आज आपकी कोई विज़िट बुक नहीं है।",
    late: "*बताने के लिए धन्यवाद*\n\nडेस्क को बता दिया गया है कि आपको देर हो रही है। तय समय या बारी निकलने के बाद पहुँचें तो डेस्क पर चेक इन करें, आप उसी समय से कतार में जुड़ेंगे। ज़्यादा देर हो तो डेस्क से नया समय माँगें।",
    help: "*संदेश क्लिनिक को भेज दिया गया*\n\nडेस्क से कोई जल्दी ही यहीं जवाब देगा। अपना सवाल नीचे लिखें।",
    deskGotIt: "धन्यवाद, आपका संदेश क्लिनिक तक पहुँच गया है। डेस्क से कोई यहीं जवाब देगा।\n\nबुकिंग या विज़िट देखने के लिए *MENU* भेजें।",
    helpNoReply: (phone) => `*आपका संदेश क्लिनिक तक पहुँचेगा*\n\nअपना संदेश नीचे लिखें। क्लिनिक इसे पढ़ सकता है, पर इस चैट में जवाब नहीं देता।${phone ? ` जवाब के लिए ${phone} पर कॉल करें।` : " जवाब के लिए क्लिनिक को कॉल करें।"}`,
    deskGotItNoReply: (phone) => `धन्यवाद, आपका संदेश क्लिनिक तक पहुँच गया है। ${phone ? `जवाब के लिए ${phone} पर कॉल करें।` : "जवाब के लिए क्लिनिक को कॉल करें।"}\n\nबुकिंग या विज़िट देखने के लिए *MENU* भेजें।`,
    helpHintNoReply: "क्लिनिक के लिए संदेश छोड़ें",
    bookedCard: (v) =>
      `*बुकिंग पक्की हो गई* ✅\n\nमरीज़: ${v.patient}\nडॉक्टर: ${v.doctor}\nतारीख: ${v.date}${v.time ? `\nसमय: ${v.time}` : ""}\nकतार नंबर: ${v.queueNo}\n\nलाइव कतार:\n${v.link}\n\nकृपया 10 मिनट पहले पहुँचें।`,
    movedCard: (v) =>
      `*विज़िट बदल गई* ✅\n\nमरीज़: ${v.patient}\nडॉक्टर: ${v.doctor}${v.was ? `\nपहले की तारीख: ${v.was}` : ""}\nनई तारीख: ${v.date}${v.time ? `\nसमय: ${v.time}` : ""}\nनया कतार नंबर: ${v.queueNo}\n\nलाइव कतार:\n${v.link}`,
    followUpNone: "आपकी पिछली विज़िट नहीं मिली, कृपया डॉक्टर चुनें।",
    withDoctorNow: "आप अभी डॉक्टर के पास हैं, इसलिए यह विज़िट नहीं बदली जा सकती। कृपया डेस्क से बात करें।",
    withDoctorNowCancel: "आप अभी डॉक्टर के पास हैं, इसलिए यह विज़िट रद्द नहीं की जा सकती। कृपया डेस्क से बात करें।",
    sameDay: (date) => `आपकी विज़िट पहले से ${date} को है। कृपया दूसरा दिन चुनें।`,
    alreadyThatDay: "इस मरीज़ की उस दिन इसी डॉक्टर के साथ पहले से विज़िट है। कृपया दूसरा दिन चुनें।",
    slotDropped: "नए दिन पर आपका पुराना समय खाली नहीं है, इसलिए आपको कतार के क्रम में देखा जाएगा।",
    confirmedComing: "*पुष्टि के लिए धन्यवाद* ✅\n\nविज़िट पर मिलते हैं। डेस्क पर अपना कतार नंबर बताएँ।",
    rescheduleAsk: (visit, time) =>
      `*तारीख या समय बदलें*\n\n${visit}\nसमय: ${time ?? "कतार के क्रम में"}\n\nक्या बदलना है? नई चुनने तक आपकी विज़िट बुक रहेगी।`,
    sameDayTime: "उसी दिन दूसरा समय",
    anotherDay: "दूसरा दिन",
    anyTimeQueue: "कोई भी समय (कतार)",
    timePrompt: (day, current) => `*नया समय चुनें*\n\n${day} · अभी ${current ?? "कतार के क्रम में"}\n\nये समय खाली हैं। आपका कतार नंबर वही रहेगा।`,
    dayTimePrompt: (day) => `*${day} का समय चुनें*\n\nये समय खाली हैं। या कतार में जुड़ें और कभी भी आएँ।`,
    timeHint: "या समय लिखें, जैसे *11:30* या *5 pm*।",
    noOtherTime: (day) => `${day} को कोई और समय खाली नहीं है। आप दूसरा दिन चुन सकते हैं, या विज़िट जैसी है वैसी रहने दें।`,
    timeChanged: (v) =>
      `*समय बदल गया* ✅\n\nमरीज़: ${v.patient}\nडॉक्टर: ${v.doctor}\nतारीख: ${v.date}\nनया समय: ${v.time ?? "कतार के क्रम में"}${v.was ? `\nपहले का समय: ${v.was}` : ""}\nकतार नंबर: ${v.queueNo} (पहले जैसा)\n\nलाइव कतार:\n${v.link}`,
    checkedInTime: "आप क्लिनिक में चेक-इन कर चुके हैं, इसलिए समय यहाँ नहीं बदल सकता। कृपया डेस्क से कहें।",
    pickFromList: "कृपया ऊपर दिए विकल्प पर टैप करें, या समय लिखें जैसे 11:30।",
    slotTakenNow: "वह समय अभी किसी और ने ले लिया। कृपया दूसरा समय चुनें।",
    slotNotOffered: "वह समय खाली नहीं है। कृपया ऊपर दिए समय में से चुनें।",
    changeLink: (visit, time, link) =>
      `*तारीख या समय बदलें*\n\n${visit}\nसमय: ${time ?? "कतार के क्रम में"}\n\nयहाँ नया दिन चुनें, समय के साथ या कतार के क्रम में। नया पक्का होने तक आपकी विज़िट बुक रहेगी:\n${link}`,
    futureOnly: "कृपया आज के बाद का दिन चुनें।",
  },
};

export function botText(language: BotLanguage): Messages {
  return messages[language];
}

export function isBotLanguage(value: string | undefined): value is BotLanguage {
  // A chat saved in a language no longer offered falls back to English.
  return value === "en" || value === "hi";
}

/** A reply that names a language, in any of the scripts a patient might use. */
export function languageRequest(text: string): BotLanguage | null {
  const word = text.trim().toLowerCase();
  if (word === "english" || word === "अंग्रेज़ी" || word === "અંગ્રેજી") return "en";
  if (word === "hindi" || word === "हिंदी" || word === "हिन्दी") return "hi";
  return null;
}

/** The language a message is written in, when its script gives that away. */
export function scriptLanguage(text: string): BotLanguage | null {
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
  | "here"
  | "late"
  | "help"
  | "location"
  | "timings"
  | "fees"
  | "rate_great"
  | "rate_good"
  | "rate_bad"
  | "language"
  | "dose_taken"
  | "dose_missed";

const KEYWORD_NAMES = new Set<string>([
  "menu", "status", "cancel", "change", "rebook", "stop", "start", "book", "followup", "onway", "here", "late", "help",
  "location", "timings", "fees", "rate_great", "rate_good", "rate_bad", "language", "dose_taken", "dose_missed",
]);

const KEYWORDS: Record<string, BotKeyword> = {
  // The medicine reminder's buttons, also typed.
  // At the clinic already: no more queue messages until the visit is done.
  "i'm at the clinic": "here",
  "im at the clinic": "here",
  "i am at the clinic": "here",
  "at the clinic": "here",
  "i'm here": "here",
  "i am here": "here",
  "reached": "here",
  "pahunch gaya": "here",
  "pahunch gayi": "here",
  "pahuch gaya": "here",
  "pahuch gayi": "here",
  "aa gaya": "here",
  "aa gayi": "here",
  "clinic pe hu": "here",
  "clinic par hu": "here",
  "clinic mein hoon": "here",
  "clinic me hu": "here",
  "waiting room": "here",
  "पहुँच गया": "here",
  "पहुंच गया": "here",
  "पहुँच गई": "here",
  "पहुंच गई": "here",
  "आ गया": "here",
  "आ गई": "here",
  "પહોંચી ગયો": "here",
  "પહોંચી ગઈ": "here",
  "આવી ગયો": "here",
  "le li": "dose_taken",
  "dawai le li": "dose_taken",
  "ले ली": "dose_taken",
  "nahi li": "dose_missed",
  "नहीं ली": "dose_missed",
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
  "change time": "change",
  "change date or time": "change",
  "change date/time": "change",
  reschedule: "change",
  "समय बदलें": "change",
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
  return KEYWORDS[word] ?? (TEMPLATE_BUTTON_KEYWORDS[word] as BotKeyword | undefined) ?? ACTION_TITLES.get(word) ?? (isGreeting(text) ? "menu" : null);
}

/** Lower case, without punctuation or emoji: "Hi!! 🙏" and "hi" are the same message. */
function plainWords(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
}

/** Only a greeting ("hii", "namaste ji", "good morning doctor"), with no request in it. */
export function isGreeting(text: string): boolean {
  return /^(hi+|he+y+|hello+|helo|hlo|hallo|namaste|namaskar|pranam|ram ram|jai (shree|shri) krishna|kem cho|salaam|salam|good (morning|afternoon|evening)|नमस्ते|नमस्कार|प्रणाम|हैलो|हेलो|हाय|राम राम|નમસ્તે|કેમ છો)( (ji|sir|madam|mam|maam|doctor|dr|there|जी|सर|मैडम|डॉक्टर))*$/.test(plainWords(text));
}

/** "Back" during a booking: the question before this one. */
export function isBack(text: string): boolean {
  return /^(back|go back|wapas|peeche|piche|वापस|पीछे)$/.test(plainWords(text));
}

/** "Late ho jaunga", "running late": their own delay, not a remark about the clinic's. */
export function saysRunningLate(text: string): boolean {
  return /( late ho (jaunga|jaungi|jayenge|jayega|jaega|raha|rahi|gaya|gayi)| (late|der se) (aaunga|aaungi|aunga|aungi|aayenge|ayenge|pahunch|pahuch)| der ho (jayegi|jaegi|rahi|gayi)| running late| (will be|ll be|am|m) late |लेट हो|लेट आऊँ|लेट आऊं|देर हो (जाएगी|रही)|देर से (आऊँ|आऊं|पहुँ|पहुं))/.test(` ${plainWords(text)} `);
}

/** "Call me", "baat karni hai", "talk to doctor": they want a person, not the bot. */
export function wantsPerson(text: string): boolean {
  return /( call me | call back | callback | call kar| phone kar| baat kar| (speak|talk) (to|with) |कॉल कर|फ़ोन कर|फोन कर|बात कर)/.test(` ${plainWords(text)} `);
}

/**
 * Reads like a question, so it is never saved as a patient's name. "Kahan" and "Kab" alone are not
 * enough: Kahan Singh is a name, "clinic kahan hai" is a question.
 */
export function isQuestion(text: string): boolean {
  const t = ` ${plainWords(text)} `;
  return (
    text.includes("?") ||
    /( (kitna|kitni|kitne|kya|kaise|where|what|when|how|which) | कितन| क्या )/.test(t) ||
    (/( (kahan|kaha|kab) | कहाँ | कहां | कब )/.test(t) && /( (hai|he|h|hain|aana|khul\w*|milega|milenge) | है | हैं | आना )/.test(t))
  );
}

/** "34", "34 years", "6 saal", "८ साल", and "8 months" (a baby: 0). Null when it is not an age. */
export function parseAge(text: string): number | null {
  const t = plainWords(text.replace(/[०-९]/g, (digit) => String(digit.charCodeAt(0) - 0x0966)));
  const match = t.match(/^(?:age |umar |umra |उम्र )?(\d{1,3})(?: ?([\p{L}\p{M}]+(?: (?:old|ka|ki|का|की))?))?$/u);
  if (!match || /\d[.,]\d/.test(text)) return null;
  const count = Number(match[1]);
  const unit = match[2] ?? "";
  if (/^(months?|mahin[ae]|mahine ka|mahine ki|महीन[ाे]|days?|din|दिन|weeks?|hafte)/.test(unit)) {
    return /^(month|mahin|महीन)/.test(unit) ? Math.floor(count / 12) : 0;
  }
  if (unit && !/^(y|yr|yrs|years?|saal|sal|baras|varsh|साल|वर्ष|बरस)( |$)/.test(unit)) return null;
  return count <= 120 ? count : null;
}

/** The patient's gender from a tap, a number, or the word they use at home. */
export function parseGender(text: string): "male" | "female" | "other" | null {
  const choice = parseChoice(text);
  if (choice !== null) return choice === 1 ? "male" : choice === 2 ? "female" : choice === 3 ? "other" : null;
  const word = plainWords(text).split(" ")[0] ?? "";
  if (/^(m|male|man|boy|gents|purush|aadmi|admi|mard|ladka|पुरुष|आदमी|लड़का|लड़का)$/.test(word)) return "male";
  if (/^(f|female|woman|lady|ladies|girl|mahila|aurat|stri|ladki|महिला|औरत|स्त्री|लड़की|लड़की)$/.test(word)) return "female";
  if (/^(o|other|others|anya|अन्य)$/.test(word)) return "other";
  return null;
}
/** The bot's own button titles, in every language, typed instead of tapped ("तारीख बदलें"). */
const ACTION_TITLES = new Map<string, BotKeyword>(
  (Object.keys(messages) as BotLanguage[]).flatMap((language) =>
    Object.entries(messages[language].actions).map(([key, title]) => [title.toLowerCase(), key as BotKeyword] as const),
  ),
);

const CONSENT_WORDS = new Set(["yes", "y", "agree", "i agree", "haan", "han", "ha", "ji", "हाँ", "हां", "जी", "હા", "1"]);

export function isConsent(text: string): boolean {
  const word = text.trim().toLowerCase().replace(/^1[.)]\s*/, "").replace(/[.!।\s]+$/, "");
  // A tapped "1. Yes, I agree" arrives as its title; its first word is the answer.
  return CONSENT_WORDS.has(word) || CONSENT_WORDS.has(word.split(/[\s,]+/)[0] ?? "");
}

export function isToday(text: string) {
  return ["today", "aaj", "aj", "आज", "આજે", "aaje"].includes(text.trim().toLowerCase());
}

export function isTomorrow(text: string) {
  return ["tomorrow", "kal", "kale", "कल", "કાલે"].includes(text.trim().toLowerCase());
}

export function isDayAfterTomorrow(text: string) {
  return ["day after tomorrow", "parso", "parson", "परसों"].includes(text.trim().toLowerCase());
}

/** The number at the start of a reply: "2" or a tapped "2. Tue 3 Nov". */
export function parseChoice(text: string): number | null {
  const match = text.trim().match(/^(\d{1,2})(?:[.)\s]|$)/);
  return match ? Number(match[1]) : null;
}

const LOCALES: Record<BotLanguage, string> = { en: "en-IN", hi: "hi-IN" };

export function dayLabel(isoDate: string, language: BotLanguage) {
  return new Intl.DateTimeFormat(LOCALES[language], { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).format(
    new Date(`${isoDate}T00:00:00.000Z`),
  );
}

/**
 * What a patient means when they write in their own words ("date change karni hai", "reschedule",
 * "kal nahi aa paunga"), for the actions the menu offers. Only used outside a question that expects
 * free text, such as the patient's name.
 */
/**
 * "ok", "thanks", 👍: the patient is closing the chat, not asking anything. Answering it with the
 * whole menu again is the most irritating thing a bot can do, so it gets no reply.
 */
export function isAcknowledgement(text: string): boolean {
  const raw = text.trim();
  if (!raw) return false;
  // Only emoji or punctuation (👍, 🙏, 👌, ✅, "..."): nothing to answer.
  if (!/[\p{L}\p{N}]/u.test(raw)) return true;
  const t = raw.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  return /^(ok|okay|okk|okkk|k|kk|ok ji|ji ok|ok sir|ok madam|ok mam|ok thanks|ok thank you|okay thanks|thanks|thank you|thank u|thanku|thankyou|thnx|thx|ty|tq|done|noted|fine|alright|theek hai|thik hai|thik h|theek h|ji|ji haan|haan ji|accha|acha|achha|dhanyavad|dhanyawad|shukriya|ठीक है|ओके|जी|धन्यवाद|शुक्रिया|ठीक|બરાબર|આભાર|સારું|ઓકે)( ji| sir| madam| mam)?$/.test(t);
}

/** "kitne baje aana hai", "kab aana hai": when to come. With a visit booked, its status; otherwise the timings. */
export function asksWhenToCome(text: string): boolean {
  const t = ` ${text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim()} `;
  return /( kitne baje| kitne bje| kitni baje| kab aana| kab aau| kab aaun| kab aaoon| kab aayu| kab tak aana| what time| when should i come| when to come| कितने बजे| कब आना| કેટલા વાગ્યે| ક્યારે આવવ)/.test(t);
}

export function typedIntent(text: string): "change" | "cancel" | "status" | "book" | null {
  const t = ` ${text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim()} `;
  if (t.trim().length === 0 || t.length > 120) return null;
  const has = (pattern: RegExp) => pattern.test(t);
  const visitWord = /(date|day|din|tarikh|tareekh|tarik|time|appointment|appoinment|apointment|appt|visit|booking|token|तारीख|तारिख|दिन|समय|अपॉइंटमेंट|विज़िट|बुकिंग|તારીખ|દિવસ|સમય|મુલાકાત|એપોઇન્ટમેન્ટ)/;
  if (has(/(reschedul|re schedul|postpone|prepone|preepone|aage kar|aage karo|peeche kar)/)) return "change";
  if (has(/(change|chenge|badal|badl|shift|move|बदल|बदलन|બદલ|ખસેડ|दूसरे दिन|dusre din|doosre din|biji tarikh|બીજા દિવસ)/) && (has(visitWord) || has(/ (change|badalna|badalni|badlo|बदलें|બદલો) /))) {
    return "change";
  }
  if (has(/(cancel|cancle|cansel|radd|rad kar|रद्द|रद|રદ|nahi aa paung|nahi aaunga|nahi aaungi|nahi aa sakt|nahi aa saku|नहीं आ पा|नहीं आऊं|નહીં આવી શક|નહિ આવી શક|not coming|can t come|cannot come|won t come)/)) return "cancel";
  if (has(/( my (visit|appointment|booking|token)|token (no|number|kya|kitna)|queue (no|number)|mera (number|token|no)|meri (appointment|booking)|kitne number|kab (aayega|aega|ayega) (number|mera)|status|मेरा नंबर|मेरी विज़िट|કતાર નંબર|મારો નંબર)/)) return "status";
  if (has(/(book|appointment|appoinment|apointment|milna hai|dikhana hai|dikhana h |checkup|check up| aa sakta| aa sakti| aa sakte|बुक|अपॉइंटमेंट|दिखाना|आ सकता|આવી શકું|બુક|એપોઇન્ટમેન્ટ|બતાવવું)/)) return "book";
  return null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS: string[][] = [
  ["sun", "sunday", "ravivar", "रविवार", "રવિવાર"],
  ["mon", "monday", "somvar", "सोमवार", "સોમવાર"],
  ["tue", "tues", "tuesday", "mangalvar", "मंगलवार", "મંગળવાર"],
  ["wed", "wednesday", "budhvar", "बुधवार", "બુધવાર"],
  ["thu", "thur", "thurs", "thursday", "guruvar", "गुरुवार", "ગુરુવાર"],
  ["fri", "friday", "shukravar", "शुक्रवार", "શુક્રવાર"],
  ["sat", "saturday", "shanivar", "शनिवार", "શનિવાર"],
];

/**
 * One of the offered days, from how a person writes a date: "20/11", "20-11-2026", "20 Nov",
 * "Nov 20", "friday", or a bare day of the month ("20") when it is not a choice number.
 */
export function typedDay(text: string, offered: string[], choices = offered.length): string | null {
  const t = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  const byDayMonth = (day: number, month: number | null) =>
    offered.find((iso) => Number(iso.slice(8, 10)) === day && (month === null || Number(iso.slice(5, 7)) === month)) ?? null;
  let m = t.match(/^(\d{1,2})[\/\-. ](\d{1,2})(?:[\/\-. ](\d{2,4}))?$/);
  if (m) return byDayMonth(Number(m[1]), Number(m[2]));
  m = t.match(/^(\d{1,2})(?:st|nd|rd|th)? ?([a-z]{3,})/);
  if (m) {
    const month = MONTHS.findIndex((name) => m![2]!.startsWith(name));
    if (month >= 0) return byDayMonth(Number(m[1]), month + 1);
  }
  m = t.match(/^([a-z]{3,}) ?(\d{1,2})$/);
  if (m) {
    const month = MONTHS.findIndex((name) => m![1]!.startsWith(name));
    if (month >= 0) return byDayMonth(Number(m[2]), month + 1);
  }
  const weekday = WEEKDAYS.findIndex((names) => names.includes(t));
  if (weekday >= 0) return offered.find((iso) => new Date(`${iso}T00:00:00Z`).getUTCDay() === weekday) ?? null;
  m = t.match(/^(\d{1,2})$/);
  if (m && Number(m[1]) > choices) return byDayMonth(Number(m[1]), null);
  return null;
}

/** "18 Nov" in the patient's language, short enough for a list row. */
export function shortDay(isoDate: string, language: BotLanguage) {
  return new Intl.DateTimeFormat(LOCALES[language], { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${isoDate}T00:00:00.000Z`));
}
