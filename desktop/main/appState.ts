let quitting = false

/** 托盘“退出”和系统退出共用的标志，避免 close-to-tray 把退出再次拦回。 */
export const isQuitting = (): boolean => quitting

export const beginQuit = (): void => {
  quitting = true
}
