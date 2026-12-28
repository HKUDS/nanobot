import { commandLocale } from "../../../packages/client-events/command-result"

export function terminalLocale(): string {
  const raw = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale
  return commandLocale(raw)
}

const emptyFinalMessages: Record<string, string> = {
  en: "The model did not return a final reply.",
  es: "El modelo no devolvió una respuesta final.",
  fr: "Le modèle n’a pas fourni de réponse finale.",
  id: "Model tidak memberikan jawaban akhir.",
  ja: "モデルから最終回答が返されませんでした。",
  ko: "모델이 최종 답변을 반환하지 않았습니다.",
  "pt-BR": "O modelo não retornou uma resposta final.",
  vi: "Mô hình không trả về câu trả lời cuối cùng.",
  "zh-CN": "模型未返回最终答复。",
  "zh-TW": "模型未傳回最終答覆。",
}

const outputLimitMessages: Record<string, string> = {
  en: "The model reached its output limit before returning a final answer.",
  es: "El modelo alcanzó su límite de salida antes de dar una respuesta final.",
  fr: "Le modèle a atteint sa limite de sortie avant de donner une réponse finale.",
  id: "Model mencapai batas keluaran sebelum memberikan jawaban akhir.",
  ja: "モデルは最終回答を返す前に出力上限に達しました。",
  ko: "모델이 최종 답변을 반환하기 전에 출력 한도에 도달했습니다.",
  "pt-BR": "O modelo atingiu o limite de saída antes de dar uma resposta final.",
  vi: "Mô hình đã đạt giới hạn đầu ra trước khi đưa ra câu trả lời cuối cùng.",
  "zh-CN": "模型在给出最终答复前已达到输出上限。",
  "zh-TW": "模型在給出最終答覆前已達輸出上限。",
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
