const messages = {
  en: { tool: "A tool failed before the request could finish", internal: "An internal error prevented the request from finishing" },
  es: { tool: "Una herramienta falló antes de completar la solicitud", internal: "Un error interno impidió completar la solicitud" },
  fr: { tool: "Un outil a échoué avant la fin de la requête", internal: "Une erreur interne a empêché la requête d’aboutir" },
  id: { tool: "Alat gagal sebelum permintaan selesai", internal: "Permintaan tidak dapat diselesaikan karena kesalahan internal" },
  ja: { tool: "リクエストが完了する前にツールでエラーが発生しました", internal: "内部エラーのためリクエストを完了できませんでした" },
  ko: { tool: "요청이 완료되기 전에 도구가 실패했습니다", internal: "내부 오류로 요청을 완료하지 못했습니다" },
  lv: { tool: "Rīks neizdevās pirms pieprasījuma pabeigšanas", internal: "Iekšēja kļūda neļāva pabeigt pieprasījumu" },
  pl: { tool: "Wystąpił błąd narzędzia przed zakończeniem żądania", internal: "Błąd wewnętrzny uniemożliwił wykonanie żądania" },
  "pt-BR": { tool: "Uma ferramenta falhou antes de concluir a solicitação", internal: "Um erro interno impediu a conclusão da solicitação" },
  ru: { tool: "Инструмент завершился с ошибкой до завершения запроса", internal: "Внутренняя ошибка помешала завершить запрос" },
  sv: { tool: "Ett verktyg misslyckades innan begäran kunde slutföras", internal: "Ett internt fel förhindrade att begäran kunde slutföras" },
  vi: { tool: "Một công cụ gặp lỗi trước khi yêu cầu hoàn tất", internal: "Không thể hoàn tất yêu cầu do lỗi nội bộ" },
  "zh-CN": { tool: "工具执行失败", internal: "请求因内部错误未能完成" },
  "zh-TW": { tool: "工具執行失敗", internal: "請求因內部錯誤未能完成" },
} satisfies Record<string, { tool: string; internal: string }>

export function nonModelFailureLine(kind: string | undefined, locale: string): string {
  const copy = Object.hasOwn(messages, locale) ? messages[locale as keyof typeof messages] : messages.en
  return kind === "tool" ? copy.tool : copy.internal
}

const contextWindowMessages = {
  en: "This request exceeds the model's context window. Shorten your input or start a new session with /new.",
  es: "La solicitud supera la ventana de contexto del modelo. Acorta el mensaje o inicia una sesión con /new.",
  fr: "La requête dépasse la fenêtre de contexte du modèle. Raccourcissez le message ou ouvrez une nouvelle session avec /new.",
  id: "Permintaan ini melebihi jendela konteks model. Persingkat pesan atau mulai sesi baru dengan /new.",
  ja: "モデルのコンテキスト上限を超えました。入力を短くするか、/new で新しいセッションを開始してください。",
  ko: "모델의 컨텍스트 한도를 초과했습니다. 입력을 줄이거나 /new 명령으로 새 세션을 시작하세요.",
  lv: "Šis pieprasījums pārsniedz modeļa konteksta logu. Saīsiniet ziņojumu vai sāciet jaunu sesiju ar /new.",
  pl: "Żądanie przekracza rozmiar okna kontekstu modelu. Skróć wiadomość lub rozpocznij nową sesję poleceniem /new.",
  "pt-BR": "A solicitação excede a janela de contexto do modelo. Encurte a mensagem ou inicie uma nova sessão com /new.",
  ru: "Запрос превышает размер контекстного окна модели. Сократите сообщение или начните новый сеанс с помощью /new.",
  sv: "Begäran överskrider modellens kontextfönster. Korta ner ditt meddelande eller starta en ny session med /new.",
  vi: "Yêu cầu vượt quá cửa sổ ngữ cảnh của mô hình. Hãy rút ngắn nội dung hoặc bắt đầu phiên mới bằng /new.",
  "zh-CN": "请求超出模型的上下文窗口。请缩短输入，或用 /new 开启新会话。",
  "zh-TW": "請求超出模型的上下文視窗。請縮短輸入，或用 /new 開啟新對話。",
} satisfies Record<keyof typeof messages, string>

export function contextWindowFailureLine(locale: string): string {
  const key = Object.hasOwn(contextWindowMessages, locale) ? locale as keyof typeof contextWindowMessages : "en"
  return contextWindowMessages[key]
}
