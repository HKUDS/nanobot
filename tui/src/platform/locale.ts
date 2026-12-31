import { commandLocale } from "../../../packages/client-events/command-result"

export function terminalLocale(): string {
  const raw = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale
  return commandLocale(raw)
}

const emptyFinalMessages: Record<string, string> = {
  en: "The model did not return a final reply.",
  es: "El modelo no devolvió una respuesta final.",
  fr: "Le modèle n’a pas fourni de réponse finale.",
  he: "המודל לא החזיר תשובה סופית.",
  id: "Model tidak memberikan jawaban akhir.",
  ja: "モデルから最終回答が返されませんでした。",
  ko: "모델이 최종 답변을 반환하지 않았습니다.",
  lv: "Modelis neatgrieza galīgo atbildi.",
  pl: "Model nie zwrócił końcowej odpowiedzi.",
  "pt-BR": "O modelo não retornou uma resposta final.",
  ru: "Модель не вернула итоговый ответ.",
  sv: "Modellen returnerade inget slutsvar.",
  vi: "Mô hình không trả về câu trả lời cuối cùng.",
  "zh-CN": "模型未返回最终答复。",
  "zh-TW": "模型未傳回最終答覆。",
}

const outputLimitMessages: Record<string, string> = {
  en: "The model reached its output limit before returning a final answer.",
  es: "El modelo alcanzó su límite de salida antes de dar una respuesta final.",
  fr: "Le modèle a atteint sa limite de sortie avant de donner une réponse finale.",
  he: "המודל הגיע למגבלת הפלט לפני שהחזיר תשובה סופית.",
  id: "Model mencapai batas keluaran sebelum memberikan jawaban akhir.",
  ja: "モデルは最終回答を返す前に出力上限に達しました。",
  ko: "모델이 최종 답변을 반환하기 전에 출력 한도에 도달했습니다.",
  lv: "Modelis sasniedza izvades ierobežojumu pirms galīgās atbildes.",
  pl: "Model osiągnął limit wyjścia przed zwróceniem końcowej odpowiedzi.",
  "pt-BR": "O modelo atingiu o limite de saída antes de dar uma resposta final.",
  ru: "Модель достигла лимита вывода до получения итогового ответа.",
  sv: "Modellen nådde utdatagränsen innan ett slutsvar gavs.",
  vi: "Mô hình đã đạt giới hạn đầu ra trước khi đưa ra câu trả lời cuối cùng.",
  "zh-CN": "模型在给出最终答复前已达到输出上限。",
  "zh-TW": "模型在給出最終答覆前已達輸出上限。",
}

export interface FooterHintCopy {
  type: string
  control: string
  resume: string
  dismiss: string
  arrowsOrClick: string
  choose: string
  apply: string
  close: string
  insert: string
  filter: string
  branch: string
  complete: string
  open: string
  round: string
  scroll: string
  latest: string
  contextUsage: (percentage: number) => string
}

const englishFooterCopy: FooterHintCopy = {
  type: "type",
  control: "control",
  resume: "continue",
  dismiss: "dismiss",
  arrowsOrClick: "↑↓/click",
  choose: "choose",
  apply: "apply",
  close: "close",
  insert: "insert",
  filter: "filter",
  branch: "branch",
  complete: "complete",
  open: "open",
  round: "round",
  scroll: "scroll",
  latest: "latest",
  contextUsage: (percentage) => `${percentage}% context`,
}

const footerCopyByLocale: Record<string, FooterHintCopy> = {
  en: englishFooterCopy,
  "zh-CN": {
    type: "输入",
    control: "切换",
    resume: "继续",
    dismiss: "忽略",
    arrowsOrClick: "↑↓/点击",
    choose: "选择",
    apply: "应用",
    close: "关闭",
    insert: "插入",
    filter: "筛选",
    branch: "分支",
    complete: "补全",
    open: "打开",
    round: "轮次",
    scroll: "滚动",
    latest: "最新",
    contextUsage: (percentage) => `${percentage}% 上下文`,
  },
  "zh-TW": {
    type: "輸入",
    control: "切換",
    resume: "繼續",
    dismiss: "忽略",
    arrowsOrClick: "↑↓/點擊",
    choose: "選擇",
    apply: "套用",
    close: "關閉",
    insert: "插入",
    filter: "篩選",
    branch: "分支",
    complete: "補齊",
    open: "開啟",
    round: "輪次",
    scroll: "捲動",
    latest: "最新",
    contextUsage: (percentage) => `${percentage}% 上下文`,
  },
  fr: {
    type: "taper",
    control: "changer",
    resume: "continuer",
    dismiss: "ignorer",
    arrowsOrClick: "↑↓/clic",
    choose: "choisir",
    apply: "appliquer",
    close: "fermer",
    insert: "insérer",
    filter: "filtrer",
    branch: "brancher",
    complete: "compléter",
    open: "ouvrir",
    round: "tour",
    scroll: "défiler",
    latest: "dernier",
    contextUsage: (percentage) => `${percentage}% contexte`,
  },
  ja: {
    type: "入力",
    control: "切替",
    resume: "続行",
    dismiss: "無視",
    arrowsOrClick: "↑↓/クリック",
    choose: "選択",
    apply: "適用",
    close: "閉じる",
    insert: "挿入",
    filter: "絞り込み",
    branch: "分岐",
    complete: "補完",
    open: "開く",
    round: "ラウンド",
    scroll: "スクロール",
    latest: "最新",
    contextUsage: (percentage) => `コンテキスト ${percentage}%`,
  },
  ko: {
    type: "입력",
    control: "전환",
    resume: "계속",
    dismiss: "무시",
    arrowsOrClick: "↑↓/클릭",
    choose: "선택",
    apply: "적용",
    close: "닫기",
    insert: "삽입",
    filter: "필터",
    branch: "분기",
    complete: "자동 완성",
    open: "열기",
    round: "라운드",
    scroll: "스크롤",
    latest: "최신",
    contextUsage: (percentage) => `컨텍스트 ${percentage}%`,
  },
  es: {
    type: "escribir",
    control: "cambiar",
    resume: "continuar",
    dismiss: "descartar",
    arrowsOrClick: "↑↓/clic",
    choose: "elegir",
    apply: "aplicar",
    close: "cerrar",
    insert: "insertar",
    filter: "filtrar",
    branch: "ramificar",
    complete: "completar",
    open: "abrir",
    round: "ronda",
    scroll: "desplazar",
    latest: "último",
    contextUsage: (percentage) => `${percentage}% contexto`,
  },
  "pt-BR": {
    type: "digitar",
    control: "alternar",
    resume: "continuar",
    dismiss: "dispensar",
    arrowsOrClick: "↑↓/clique",
    choose: "escolher",
    apply: "aplicar",
    close: "fechar",
    insert: "inserir",
    filter: "filtrar",
    branch: "ramificar",
    complete: "completar",
    open: "abrir",
    round: "rodada",
    scroll: "rolar",
    latest: "mais recente",
    contextUsage: (percentage) => `${percentage}% contexto`,
  },
  vi: {
    type: "gõ",
    control: "chuyển",
    resume: "tiếp tục",
    dismiss: "bỏ qua",
    arrowsOrClick: "↑↓/nhấp",
    choose: "chọn",
    apply: "áp dụng",
    close: "đóng",
    insert: "chèn",
    filter: "lọc",
    branch: "rẽ nhánh",
    complete: "điền lệnh",
    open: "mở",
    round: "lượt",
    scroll: "cuộn",
    latest: "mới nhất",
    contextUsage: (percentage) => `${percentage}% ngữ cảnh`,
  },
  id: {
    type: "ketik",
    control: "alih",
    resume: "lanjutkan",
    dismiss: "abaikan",
    arrowsOrClick: "↑↓/klik",
    choose: "pilih",
    apply: "terapkan",
    close: "tutup",
    insert: "sisipkan",
    filter: "saring",
    branch: "cabangkan",
    complete: "lengkapi",
    open: "buka",
    round: "putaran",
    scroll: "gulir",
    latest: "terbaru",
    contextUsage: (percentage) => `${percentage}% konteks`,
  },
  he: {
    type: "הקלד",
    control: "החלף",
    resume: "המשך",
    dismiss: "התעלם",
    arrowsOrClick: "↑↓/לחיצה",
    choose: "בחר",
    apply: "החל",
    close: "סגור",
    insert: "הוסף",
    filter: "סנן",
    branch: "פצל",
    complete: "השלם",
    open: "פתח",
    round: "סבב",
    scroll: "גלול",
    latest: "אחרון",
    contextUsage: (percentage) => `${percentage}% הקשר`,
  },
  ru: {
    type: "ввод",
    control: "сменить",
    resume: "продолжить",
    dismiss: "отклонить",
    arrowsOrClick: "↑↓/клик",
    choose: "выбрать",
    apply: "применить",
    close: "закрыть",
    insert: "вставить",
    filter: "фильтр",
    branch: "ветка",
    complete: "дополнить",
    open: "открыть",
    round: "раунд",
    scroll: "прокрутка",
    latest: "в конец",
    contextUsage: (percentage) => `${percentage}% контекста`,
  },
  sv: {
    type: "skriv",
    control: "växla",
    resume: "fortsätt",
    dismiss: "avvisa",
    arrowsOrClick: "↑↓/klick",
    choose: "välj",
    apply: "verkställ",
    close: "stäng",
    insert: "infoga",
    filter: "filtrera",
    branch: "förgrena",
    complete: "komplettera",
    open: "öppna",
    round: "omgång",
    scroll: "rulla",
    latest: "senaste",
    contextUsage: (percentage) => `${percentage}% kontext`,
  },
  lv: {
    type: "rakstīt",
    control: "pārslēgt",
    resume: "turpināt",
    dismiss: "noraidīt",
    arrowsOrClick: "↑↓/klikšķis",
    choose: "izvēlēties",
    apply: "lietot",
    close: "aizvērt",
    insert: "ievietot",
    filter: "filtrēt",
    branch: "atzarot",
    complete: "pabeigt",
    open: "atvērt",
    round: "kārta",
    scroll: "ritināt",
    latest: "jaunākie",
    contextUsage: (percentage) => `${percentage}% konteksta`,
  },
  pl: {
    type: "wpisz",
    control: "przełącz",
    resume: "kontynuuj",
    dismiss: "odrzuć",
    arrowsOrClick: "↑↓/klik",
    choose: "wybierz",
    apply: "zastosuj",
    close: "zamknij",
    insert: "wstaw",
    filter: "filtruj",
    branch: "rozgałęź",
    complete: "uzupełnij",
    open: "otwórz",
    round: "runda",
    scroll: "przewiń",
    latest: "najnowsze",
    contextUsage: (percentage) => `${percentage}% kontekstu`,
  },
}

export interface MenuCopy {
  noMatches: string
  noMatchingSessions: string
  noMatchingSkills: string
  noMatchingMentions: string
  noBranchPoints: string
  branchAfterTurn: (turn: number) => string
  page: (range: string, total: number) => string
}

const englishMenuCopy: MenuCopy = {
  noMatches: "No matches",
  noMatchingSessions: "No matching sessions",
  noMatchingSkills: "No matching skills",
  noMatchingMentions: "No matching sessions or tools",
  noBranchPoints: "No completed replies to branch from",
  branchAfterTurn: (turn) => `After turn ${turn}`,
  page: (range, total) => `${range} of ${total}`,
}

const menuCopyByLocale: Record<string, MenuCopy> = {
  en: englishMenuCopy,
  "zh-CN": {
    noMatches: "无匹配项",
    noMatchingSessions: "无匹配对话",
    noMatchingSkills: "无匹配技能",
    noMatchingMentions: "无匹配对话或工具",
    noBranchPoints: "暂无可分支的已完成回复",
    branchAfterTurn: (turn) => `第 ${turn} 轮后`,
    page: (range, total) => `${range}，共 ${total} 项`,
  },
  "zh-TW": {
    noMatches: "沒有相符項目",
    noMatchingSessions: "沒有相符的對話",
    noMatchingSkills: "沒有相符的技能",
    noMatchingMentions: "沒有相符的對話或工具",
    noBranchPoints: "目前沒有可分支的已完成回覆",
    branchAfterTurn: (turn) => `第 ${turn} 輪後`,
    page: (range, total) => `${range}，共 ${total} 項`,
  },
  fr: {
    noMatches: "Aucun résultat",
    noMatchingSessions: "Aucune conversation correspondante",
    noMatchingSkills: "Aucune compétence correspondante",
    noMatchingMentions: "Aucune conversation ou outil correspondant",
    noBranchPoints: "Aucune réponse terminée à partir de laquelle créer une branche",
    branchAfterTurn: (turn) => `Après le tour ${turn}`,
    page: (range, total) => `${range} sur ${total}`,
  },
  ja: {
    noMatches: "一致する項目はありません",
    noMatchingSessions: "一致する会話はありません",
    noMatchingSkills: "一致するスキルはありません",
    noMatchingMentions: "一致する会話やツールはありません",
    noBranchPoints: "分岐できる完了済みの返信はありません",
    branchAfterTurn: (turn) => `ターン ${turn} の後`,
    page: (range, total) => `全 ${total} 件中 ${range} 件`,
  },
  ko: {
    noMatches: "일치하는 항목 없음",
    noMatchingSessions: "일치하는 대화 없음",
    noMatchingSkills: "일치하는 스킬 없음",
    noMatchingMentions: "일치하는 대화나 도구 없음",
    noBranchPoints: "분기할 수 있는 완료된 답변 없음",
    branchAfterTurn: (turn) => `${turn}번째 턴 이후`,
    page: (range, total) => `전체 ${total}개 중 ${range}`,
  },
  es: {
    noMatches: "Sin coincidencias",
    noMatchingSessions: "No hay conversaciones coincidentes",
    noMatchingSkills: "No hay habilidades coincidentes",
    noMatchingMentions: "No hay conversaciones ni herramientas coincidentes",
    noBranchPoints: "No hay respuestas completadas desde las que ramificar",
    branchAfterTurn: (turn) => `Después del turno ${turn}`,
    page: (range, total) => `${range} de ${total}`,
  },
  "pt-BR": {
    noMatches: "Sem resultados",
    noMatchingSessions: "Nenhuma conversa encontrada",
    noMatchingSkills: "Nenhuma habilidade encontrada",
    noMatchingMentions: "Nenhuma conversa ou ferramenta encontrada",
    noBranchPoints: "Nenhuma resposta concluída para ramificar",
    branchAfterTurn: (turn) => `Após o turno ${turn}`,
    page: (range, total) => `${range} de ${total}`,
  },
  vi: {
    noMatches: "Không có kết quả phù hợp",
    noMatchingSessions: "Không có cuộc trò chuyện phù hợp",
    noMatchingSkills: "Không có kỹ năng phù hợp",
    noMatchingMentions: "Không có cuộc trò chuyện hoặc công cụ phù hợp",
    noBranchPoints: "Chưa có câu trả lời hoàn tất để tạo nhánh",
    branchAfterTurn: (turn) => `Sau lượt ${turn}`,
    page: (range, total) => `${range} trong ${total}`,
  },
  id: {
    noMatches: "Tidak ada yang cocok",
    noMatchingSessions: "Tidak ada percakapan yang cocok",
    noMatchingSkills: "Tidak ada keahlian yang cocok",
    noMatchingMentions: "Tidak ada percakapan atau alat yang cocok",
    noBranchPoints: "Belum ada balasan selesai untuk dicabangkan",
    branchAfterTurn: (turn) => `Setelah giliran ${turn}`,
    page: (range, total) => `${range} dari ${total}`,
  },
  he: {
    noMatches: "אין התאמות",
    noMatchingSessions: "אין שיחות תואמות",
    noMatchingSkills: "אין מיומנויות תואמות",
    noMatchingMentions: "אין שיחות או כלים תואמים",
    noBranchPoints: "אין תשובות שהושלמו לפיצול",
    branchAfterTurn: (turn) => `אחרי תור ${turn}`,
    page: (range, total) => `${range} מתוך ${total}`,
  },
  ru: {
    noMatches: "Совпадений нет",
    noMatchingSessions: "Подходящих диалогов нет",
    noMatchingSkills: "Подходящих навыков нет",
    noMatchingMentions: "Подходящих диалогов или инструментов нет",
    noBranchPoints: "Нет завершённых ответов для ветвления",
    branchAfterTurn: (turn) => `После хода ${turn}`,
    page: (range, total) => `${range} из ${total}`,
  },
  sv: {
    noMatches: "Inga träffar",
    noMatchingSessions: "Inga matchande konversationer",
    noMatchingSkills: "Inga matchande färdigheter",
    noMatchingMentions: "Inga matchande konversationer eller verktyg",
    noBranchPoints: "Inga slutförda svar att förgrena från",
    branchAfterTurn: (turn) => `Efter tur ${turn}`,
    page: (range, total) => `${range} av ${total}`,
  },
  lv: {
    noMatches: "Nav atbilstību",
    noMatchingSessions: "Nav atbilstošu sarunu",
    noMatchingSkills: "Nav atbilstošu prasmju",
    noMatchingMentions: "Nav atbilstošu sarunu vai rīku",
    noBranchPoints: "Nav pabeigtu atbilžu, no kurām atzarot",
    branchAfterTurn: (turn) => `Pēc gājiena ${turn}`,
    page: (range, total) => `${range} no ${total}`,
  },
  pl: {
    noMatches: "Brak wyników",
    noMatchingSessions: "Brak pasujących rozmów",
    noMatchingSkills: "Brak pasujących umiejętności",
    noMatchingMentions: "Brak pasujących rozmów ani narzędzi",
    noBranchPoints: "Brak ukończonych odpowiedzi do rozgałęzienia",
    branchAfterTurn: (turn) => `Po turze ${turn}`,
    page: (range, total) => `${range} z ${total}`,
  },
}

export function footerHintCopy(locale = terminalLocale()): FooterHintCopy {
  return footerCopyByLocale[commandLocale(locale)] ?? englishFooterCopy
}

export function menuCopy(locale = terminalLocale()): MenuCopy {
  return menuCopyByLocale[commandLocale(locale)] ?? englishMenuCopy
}

function localizedLine(messages: Record<string, string>): string {
  return messages[terminalLocale()] ?? messages.en!
}

export function emptyFinalResponseLine(errorKind?: string): string | undefined {
  if (errorKind === "empty_final_response_length") return localizedLine(outputLimitMessages)
  if (errorKind === "empty_final_response") return localizedLine(emptyFinalMessages)
  return undefined
}

const exitConfirmMessages: Record<string, string> = {
  en: "Press Ctrl+C again to exit",
  es: "Pulsa Ctrl+C de nuevo para salir",
  fr: "Appuyez encore sur Ctrl+C pour quitter",
  id: "Tekan Ctrl+C lagi untuk keluar",
  ja: "もう一度 Ctrl+C を押すと終了します",
  ko: "종료하려면 Ctrl+C를 한 번 더 누르세요",
  "pt-BR": "Pressione Ctrl+C novamente para sair",
  vi: "Nhấn Ctrl+C lần nữa để thoát",
  "zh-CN": "再按一次 Ctrl+C 退出",
  "zh-TW": "再按一次 Ctrl+C 離開",
}

export function exitConfirmLine(locale = terminalLocale()): string {
  return exitConfirmMessages[locale] ?? exitConfirmMessages.en!
}

export interface HistoryEditorCopy {
  selectHint: string
  editHint: string
  confirmReplaceHint: (downstreamTurns: number) => string
  confirmDiscardHint: string
  sendingHint: string
  armHint: string
  noEditable: string
}

const englishHistoryEditorCopy: HistoryEditorCopy = {
  selectHint: "↑↓ choose message  Enter edit  Esc cancel",
  editHint: "Enter replace from here  Esc cancel",
  confirmReplaceHint: (count) => (
    count === 1
      ? "Discards 1 later turn · Enter confirm  Esc back"
      : `Discards ${count} later turns · Enter confirm  Esc back`
  ),
  confirmDiscardHint: "Unsaved edit · Esc discard  Enter keep editing",
  sendingHint: "Replacing message…",
  armHint: "Esc again to edit a message",
  noEditable: "No editable messages in view · PageUp for earlier history",
}

const historyEditorMessages: Record<string, HistoryEditorCopy> = {
  en: englishHistoryEditorCopy,
  "zh-CN": {
    selectHint: "↑↓ 选择消息  Enter 编辑  Esc 取消",
    editHint: "Enter 从此处替换  Esc 取消",
    confirmReplaceHint: (count) => `将丢弃后续 ${count} 轮对话 · Enter 确认  Esc 返回`,
    confirmDiscardHint: "编辑未保存 · Esc 放弃  Enter 继续编辑",
    sendingHint: "正在替换消息…",
    armHint: "再按一次 Esc 编辑消息",
    noEditable: "当前视野内无可编辑消息 · PageUp 查看更早记录",
  },
  "zh-TW": {
    selectHint: "↑↓ 選擇訊息  Enter 編輯  Esc 取消",
    editHint: "Enter 從此處替換  Esc 取消",
    confirmReplaceHint: (count) => `將捨棄後續 ${count} 輪對話 · Enter 確認  Esc 返回`,
    confirmDiscardHint: "編輯未儲存 · Esc 捨棄  Enter 繼續編輯",
    sendingHint: "正在替換訊息…",
    armHint: "再按一次 Esc 編輯訊息",
    noEditable: "目前範圍內無可編輯訊息 · PageUp 查看更早紀錄",
  },
  fr: {
    selectHint: "↑↓ choisir un message  Enter modifier  Esc annuler",
    editHint: "Enter remplacer à partir d’ici  Esc annuler",
    confirmReplaceHint: (count) => (
      count === 1
        ? "Supprime 1 tour suivant · Enter confirmer  Esc retour"
        : `Supprime ${count} tours suivants · Enter confirmer  Esc retour`
    ),
    confirmDiscardHint: "Modification non enregistrée · Esc ignorer  Enter continuer",
    sendingHint: "Remplacement du message…",
    armHint: "Esc à nouveau pour modifier un message",
    noEditable: "Aucun message modifiable visible · PageUp pour l’historique",
  },
  ja: {
    selectHint: "↑↓ メッセージ選択  Enter 編集  Esc キャンセル",
    editHint: "Enter ここから置換  Esc キャンセル",
    confirmReplaceHint: (count) => `以降 ${count} ターンを破棄 · Enter 確定  Esc 戻る`,
    confirmDiscardHint: "未保存の編集 · Esc 破棄  Enter 編集を続ける",
    sendingHint: "メッセージを置換中…",
    armHint: "もう一度 Esc でメッセージを編集",
    noEditable: "表示中に編集可能なメッセージはありません · PageUp で過去の履歴",
  },
  ko: {
    selectHint: "↑↓ 메시지 선택  Enter 편집  Esc 취소",
    editHint: "Enter 여기부터 교체  Esc 취소",
    confirmReplaceHint: (count) => `이후 ${count}개 턴 삭제 · Enter 확인  Esc 뒤로`,
    confirmDiscardHint: "저장되지 않은 편집 · Esc 버리기  Enter 계속 편집",
    sendingHint: "메시지 교체 중…",
    armHint: "Esc를 한 번 더 눌러 메시지 편집",
    noEditable: "표시된 편집 가능 메시지 없음 · PageUp으로 이전 기록 보기",
  },
  es: {
    selectHint: "↑↓ elegir mensaje  Enter editar  Esc cancelar",
    editHint: "Enter reemplazar desde aquí  Esc cancelar",
    confirmReplaceHint: (count) => (
      count === 1
        ? "Descarta 1 turno posterior · Enter confirmar  Esc volver"
        : `Descarta ${count} turnos posteriores · Enter confirmar  Esc volver`
    ),
    confirmDiscardHint: "Edición sin guardar · Esc descartar  Enter seguir editando",
    sendingHint: "Reemplazando mensaje…",
    armHint: "Pulsa Esc de nuevo para editar un mensaje",
    noEditable: "No hay mensajes editables a la vista · PageUp para historial anterior",
  },
  "pt-BR": {
    selectHint: "↑↓ escolher mensagem  Enter editar  Esc cancelar",
    editHint: "Enter substituir daqui  Esc cancelar",
    confirmReplaceHint: (count) => (
      count === 1
        ? "Descarta 1 turno posterior · Enter confirmar  Esc voltar"
        : `Descarta ${count} turnos posteriores · Enter confirmar  Esc voltar`
    ),
    confirmDiscardHint: "Edição não salva · Esc descartar  Enter continuar editando",
    sendingHint: "Substituindo mensagem…",
    armHint: "Esc novamente para editar uma mensagem",
    noEditable: "Nenhuma mensagem editável visível · PageUp para histórico anterior",
  },
  vi: {
    selectHint: "↑↓ chọn tin nhắn  Enter sửa  Esc hủy",
    editHint: "Enter thay từ đây  Esc hủy",
    confirmReplaceHint: (count) => `Sẽ bỏ ${count} lượt sau · Enter xác nhận  Esc quay lại`,
    confirmDiscardHint: "Bản sửa chưa lưu · Esc bỏ  Enter tiếp tục sửa",
    sendingHint: "Đang thay thế tin nhắn…",
    armHint: "Nhấn Esc lần nữa để sửa tin nhắn",
    noEditable: "Không có tin nhắn sửa được · PageUp để xem lịch sử trước",
  },
  id: {
    selectHint: "↑↓ pilih pesan  Enter edit  Esc batal",
    editHint: "Enter ganti dari sini  Esc batal",
    confirmReplaceHint: (count) => `Membuang ${count} giliran berikutnya · Enter konfirmasi  Esc kembali`,
    confirmDiscardHint: "Edit belum disimpan · Esc buang  Enter lanjut edit",
    sendingHint: "Mengganti pesan…",
    armHint: "Tekan Esc lagi untuk mengedit pesan",
    noEditable: "Tidak ada pesan yang bisa diedit · PageUp untuk riwayat lama",
  },
}

export function historyEditorCopy(locale = terminalLocale()): HistoryEditorCopy {
  return historyEditorMessages[locale] ?? englishHistoryEditorCopy
}

export interface LocalHelpCopy {
  commandsTitle: string
  shortcutsTitle: string
  shortcuts: ReadonlyArray<readonly [key: string, description: string]>
}

const englishLocalHelpCopy: LocalHelpCopy = {
  commandsTitle: "Nanobot TUI commands:",
  shortcutsTitle: "Keyboard shortcuts:",
  shortcuts: [
    ["Ctrl+C", "Copy selection, close panel, stop turn, or clear draft"],
    ["Ctrl+C×2", "Confirm exit on an empty prompt (or /exit, /quit)"],
    ["Esc×2", "Select and edit an earlier message (or /edit)"],
    ["Tab", "Queue a follow-up while busy"],
    ["Ctrl+O", "Expand or collapse tool details"],
  ],
}

const localHelpMessages: Record<string, LocalHelpCopy> = {
  en: englishLocalHelpCopy,
  "zh-CN": {
    commandsTitle: "Nanobot 终端命令：",
    shortcutsTitle: "快捷键：",
    shortcuts: [
      ["Ctrl+C", "复制选中内容、关闭面板、停止回复或清空草稿"],
      ["Ctrl+C×2", "空输入时双击确认退出（或输入 /exit、/quit）"],
      ["Esc×2", "选择并编辑历史消息（或输入 /edit）"],
      ["Tab", "助手回复时排队下一条消息"],
      ["Ctrl+O", "展开或收起工具详情"],
    ],
  },
  "zh-TW": {
    commandsTitle: "Nanobot 終端指令：",
    shortcutsTitle: "快捷鍵：",
    shortcuts: [
      ["Ctrl+C", "複製選取內容、關閉面板、停止回覆或清空草稿"],
      ["Ctrl+C×2", "空白輸入時連按兩次確認離開（或輸入 /exit、/quit）"],
      ["Esc×2", "選擇並編輯歷史訊息（或輸入 /edit）"],
      ["Tab", "助理回覆時排隊下一則訊息"],
      ["Ctrl+O", "展開或收合工具詳情"],
    ],
  },
  fr: {
    commandsTitle: "Commandes du terminal Nanobot :",
    shortcutsTitle: "Raccourcis clavier :",
    shortcuts: [
      ["Ctrl+C", "Copier la sélection, fermer un panneau, arrêter le tour ou effacer le brouillon"],
      ["Ctrl+C×2", "Confirmer la sortie sur une saisie vide (ou /exit, /quit)"],
      ["Esc×2", "Sélectionner et modifier un message précédent (ou /edit)"],
      ["Tab", "Mettre un message en file d’attente pendant une réponse"],
      ["Ctrl+O", "Déplier ou replier les détails des outils"],
    ],
  },
  ja: {
    commandsTitle: "Nanobot 端末コマンド:",
    shortcutsTitle: "キーボードショートカット:",
    shortcuts: [
      ["Ctrl+C", "選択をコピー、パネルを閉じる、応答を停止、または下書きを消去"],
      ["Ctrl+C×2", "空の入力欄で終了を確認（または /exit、/quit）"],
      ["Esc×2", "以前のメッセージを選んで編集（または /edit）"],
      ["Tab", "応答中に次のメッセージを予約"],
      ["Ctrl+O", "ツール詳細の展開・折りたたみ"],
    ],
  },
  ko: {
    commandsTitle: "Nanobot 터미널 명령:",
    shortcutsTitle: "단축키:",
    shortcuts: [
      ["Ctrl+C", "선택 복사, 패널 닫기, 응답 중지 또는 초안 지우기"],
      ["Ctrl+C×2", "빈 입력창에서 종료 확인 (또는 /exit, /quit)"],
      ["Esc×2", "이전 메시지 선택 및 편집 (또는 /edit)"],
      ["Tab", "응답 중 다음 메시지 대기열에 추가"],
      ["Ctrl+O", "도구 세부 정보 펼치기/접기"],
    ],
  },
  es: {
    commandsTitle: "Comandos de terminal de Nanobot:",
    shortcutsTitle: "Atajos de teclado:",
    shortcuts: [
      ["Ctrl+C", "Copiar selección, cerrar panel, detener turno o limpiar borrador"],
      ["Ctrl+C×2", "Confirmar salida con el campo vacío (o /exit, /quit)"],
      ["Esc×2", "Seleccionar y editar un mensaje anterior (o /edit)"],
      ["Tab", "Poner un seguimiento en cola mientras responde"],
      ["Ctrl+O", "Expandir o contraer detalles de herramientas"],
    ],
  },
  "pt-BR": {
    commandsTitle: "Comandos do terminal Nanobot:",
    shortcutsTitle: "Atalhos de teclado:",
    shortcuts: [
      ["Ctrl+C", "Copiar seleção, fechar painel, parar turno ou limpar rascunho"],
      ["Ctrl+C×2", "Confirmar saída com o campo vazio (ou /exit, /quit)"],
      ["Esc×2", "Selecionar e editar uma mensagem anterior (ou /edit)"],
      ["Tab", "Colocar próxima mensagem na fila enquanto ocupado"],
      ["Ctrl+O", "Expandir ou recolher detalhes de ferramentas"],
    ],
  },
  vi: {
    commandsTitle: "Lệnh dòng lệnh Nanobot:",
    shortcutsTitle: "Phím tắt:",
    shortcuts: [
      ["Ctrl+C", "Sao chép vùng chọn, đóng bảng, dừng lượt hoặc xóa nháp"],
      ["Ctrl+C×2", "Xác nhận thoát khi ô nhập trống (hoặc /exit, /quit)"],
      ["Esc×2", "Chọn và sửa tin nhắn trước đó (hoặc /edit)"],
      ["Tab", "Xếp hàng tin nhắn tiếp theo khi đang bận"],
      ["Ctrl+O", "Mở rộng hoặc thu gọn chi tiết công cụ"],
    ],
  },
  id: {
    commandsTitle: "Perintah terminal Nanobot:",
    shortcutsTitle: "Pintasan keyboard:",
    shortcuts: [
      ["Ctrl+C", "Salin pilihan, tutup panel, hentikan giliran, atau hapus draf"],
      ["Ctrl+C×2", "Konfirmasi keluar pada input kosong (atau /exit, /quit)"],
      ["Esc×2", "Pilih dan edit pesan sebelumnya (atau /edit)"],
      ["Tab", "Antrekan pesan lanjutan saat sibuk"],
      ["Ctrl+O", "Perluas atau ringkas detail alat"],
    ],
  },
}

export function localHelpCopy(locale = terminalLocale()): LocalHelpCopy {
  return localHelpMessages[locale] ?? englishLocalHelpCopy
}
