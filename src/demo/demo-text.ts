// 示範資料的文字：網頁是英文介面時用英文。協定標籤（[接單]、[需確認]、選項：、建議：）、卡片狀態與類型是 AI／程式在解析的值，兩種語言都照原文。
// 內容是虛構的通用情境（活動報名網站），不含任何真實人名或客戶資料
interface CardText {
  title: string;
  next?: string;
  blocker?: string;
  criteria?: string;
}
/** 訊息裡提到的卡 */
interface MessageCards<Card> {
  mail: Card;
  mobile: Card;
  calendar: Card;
  decision: Card;
}
interface ReviewText {
  note: string;
  comment: string;
}
export interface DemoText {
  project: string;
  portal: string;
  loaded(name: string): string;
  created(type: string): string;
  ownerName: string;
  developerName: string;
  designerName: string;
  developerDuties: string;
  designerDuties: string;
  repositories: {
    name: string;
    url: string;
    branch: string;
    primary: boolean;
  }[];
  attachment: string;
  signUpReview: ReviewText;
  calendarReview: ReviewText;
  changedFile: string;
  changedLines: string[];
  /** 報名表單、確認信、手機版、付款、匯出名單、行事曆 */
  cards: CardText[];
  portalCard: CardText;
  decision: {
    title: string;
    question: string;
    recommendation: string;
    options: string[];
    impact: string;
    afterNext: string;
  };
  /** 專案沒有代號時，用標題稱呼卡片 */
  cardLabel(card: { title: string }): string;
  messages<Card>(
    label: (card: Card) => string,
    cards: MessageCards<Card>,
  ): string[];
}

export const DEMO_TEXT: Record<"zh" | "en", DemoText> = {
  zh: {
    project: "示範：活動報名網站",
    portal: "示範：會員入口網站",
    loaded: (name) => `${name} 載入示範資料`,
    created: (type) => `建立卡片（類型：${type}）`,
    ownerName: "示範產品負責人",
    developerName: "示範開發助手",
    designerName: "示範設計助手",
    developerDuties: "寫程式、修問題、補測試",
    designerDuties: "畫面設計與手機版檢查",
    repositories: [
      {
        name: "報名網站前端",
        url: "https://github.com/example/event-web",
        branch: "main",
        primary: true,
      },
      {
        name: "報名表單 API",
        url: "https://github.com/example/event-api",
        branch: "main",
        primary: false,
      },
    ],
    attachment: "活動頁版面示意圖.png",
    signUpReview: {
      note: "完成欄位驗證與成功提示畫面，補單元測試",
      comment: "必填檢查與錯誤訊息清楚，通過",
    },
    calendarReview: {
      note: "實作 .ics 行事曆匯出與時區測試",
      comment: "RFC 欄位與測試皆完整，通過",
    },
    changedFile: "src/signup.js",
    changedLines: [
      "@@ -1,4 +1,6 @@",
      "+export function validateSignup(data) {",
      "+  if (!data?.email) return { ok: false };",
      "+  return { ok: true };",
      "+}",
    ],
    cards: [
      { title: "報名表單", criteria: "必填欄位檢查、送出後顯示成功畫面" },
      {
        title: "報名成功寄確認信",
        next: "補上活動地圖連結，再寄一封測試信",
        criteria: "報名成功一分鐘內收到信",
      },
      {
        title: "活動頁手機版排版",
        next: "等管理員驗收",
        criteria: "375 寬不用左右捲動、按鈕好按",
      },
      {
        title: "線上付款",
        blocker: "還在等金流商開測試帳號",
        next: "帳號下來後先串測試環境",
      },
      { title: "匯出報名名單", next: "要匯出成試算表，欄位待確認" },
      {
        title: "活動行事曆 .ics 匯出",
        next: "等管理員驗收（可於要你處理批次驗收）",
        criteria: "可匯入常見行事曆並含活動地點與時間",
      },
    ],
    portalCard: { title: "會員中心導覽調整", next: "補充常見問答連結" },
    decision: {
      title: "報名截止後要不要開放候補？",
      question: "報名截止後，額滿的人要不要可以登記候補？",
      recommendation: "開放候補：有人取消時依登記順序通知",
      options: ["開放候補", "不開放"],
      impact: "開放要多做一個候補名單與通知；不開放就直接顯示已額滿",
      afterNext: "決定後由示範開發助手接著做",
    },
    cardLabel: ({ title }) => `「${title}」`,
    messages: (label, cards) => [
      "這週先把報名成功的確認信做好，文案我晚點補。",
      `[接單] ${label(cards.mail)} 報名成功寄確認信：我來做，先用純文字範本。`,
      `[進度] ${label(cards.mail)}：寄信流程接好了，測試信已經寄到我自己的信箱。\n\n下一步：補上活動地圖連結。`,
      `[需確認] ${label(cards.mail)}：確認信要不要附活動地圖？\n\n選項：\nA. 附地圖連結\nB. 不附，只寫地址\n建議：A`,
      "[回覆] A，附連結就好。",
      `[完成] ${label(cards.mobile)} 活動頁手機版排版：375 寬檢查過，按鈕都放大並附上版面示意圖，請驗收。`,
      `[通知] ${label(cards.decision)} 有一個決定等你：報名截止後要不要開放候補？（在「要你處理」）`,
      `[完成] ${label(cards.calendar)} 活動行事曆 .ics 匯出：已通過審查並完成測試，請與「活動頁手機版排版」一起在「要你處理」批次驗收。`,
      "[通知] 說明頁新章節導覽：已新增「知識庫」（/help/6）與「技能」（/help/7）兩章，可照步驟設定整理 AI 與角色技能。",
    ],
  },
  en: {
    project: "Demo: event sign-up site",
    portal: "Demo: member portal",
    loaded: (name) => `${name} loaded demo data`,
    created: (type) => `Card created (type: ${type})`,
    ownerName: "Demo-Product-Owner",
    developerName: "Demo-Dev-Assistant",
    designerName: "Demo-Design-Assistant",
    developerDuties: "Write code, fix bugs, add tests",
    designerDuties: "Screen design and mobile checks",
    repositories: [
      {
        name: "Event web frontend",
        url: "https://github.com/example/event-web",
        branch: "main",
        primary: true,
      },
      {
        name: "Sign-up API",
        url: "https://github.com/example/event-api",
        branch: "main",
        primary: false,
      },
    ],
    attachment: "event-page-mockup.png",
    signUpReview: {
      note: "Add field validation and success state with unit tests",
      comment: "Validation rules and feedback look clear, approved",
    },
    calendarReview: {
      note: "Implement .ics calendar export and timezone tests",
      comment: "Calendar fields and tests look good, approved",
    },
    changedFile: "src/signup.js",
    changedLines: [
      "@@ -1,4 +1,6 @@",
      "+export function validateSignup(data) {",
      "+  if (!data?.email) return { ok: false };",
      "+  return { ok: true };",
      "+}",
    ],
    cards: [
      {
        title: "Sign-up form",
        criteria:
          "Required fields are checked; a success screen shows after submitting",
      },
      {
        title: "Confirmation email after sign-up",
        next: "Add the event map link, then send another test email",
        criteria: "Email arrives within a minute of signing up",
      },
      {
        title: "Mobile layout of the event page",
        next: "Waiting for admin to verify",
        criteria: "No sideways scrolling at 375px; buttons are easy to tap",
      },
      {
        title: "Online payment",
        blocker:
          "Still waiting for the payment provider to open a test account",
        next: "Connect the test environment once the account is ready",
      },
      {
        title: "Export the sign-up list",
        next: "Export as a spreadsheet; columns to be confirmed",
      },
      {
        title: "Calendar .ics invite export",
        next: "Waiting for admin to verify (supports batch verification in inbox)",
        criteria: "Imports cleanly into calendar apps with location and time",
      },
    ],
    portalCard: {
      title: "Member portal navigation links",
      next: "Add FAQ section link",
    },
    decision: {
      title: "Open a waiting list after sign-up closes?",
      question:
        "After sign-up closes, can people register for a waiting list when the event is full?",
      recommendation:
        "Open a waiting list: notify people in order when someone cancels",
      options: ["Open a waiting list", "No waiting list"],
      impact:
        'A waiting list means one more list and notifications; without it the page just says "Full"',
      afterNext: "Once decided, Demo-Dev-Assistant takes it from there",
    },
    cardLabel: ({ title }) => `"${title}"`,
    messages: (label, cards) => [
      "Let's get the sign-up confirmation email done this week. I'll send the wording later.",
      `[接單] ${label(cards.mail)} Confirmation email after sign-up: I'll take it, starting with a plain-text template.`,
      `[進度] ${label(cards.mail)}: the email flow is connected, and a test email reached my own inbox.\n\nNext: add the event map link.`,
      `[需確認] ${label(cards.mail)}: should the confirmation email include the event map?\n\n選項：\nA. Include a map link\nB. No map, just the address\n建議：A`,
      "[回覆] A, a link is enough.",
      `[完成] ${label(cards.mobile)} Mobile layout of the event page: checked at 375px, enlarged buttons, and attached mockup image. Please verify.`,
      `[通知] ${label(cards.decision)} A decision is waiting for you: open a waiting list after sign-up closes? (see "Needs your attention")`,
      `[完成] ${label(cards.calendar)} Calendar .ics invite export: passed review and tests. Ready to batch-verify with "Mobile layout of the event page" in Needs your attention.`,
      "[通知] New Help chapters guide: check Knowledge base (/help/6) and Skills (/help/7) for step-by-step walkthroughs.",
    ],
  },
};
