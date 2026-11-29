import { Menu, type MenuItemConstructorOptions } from 'electron'

/**
 * P0 只安装系统默认菜单，保证刷新、开发者工具、复制粘贴和退出可用。
 * 桌面专用命令（新建会话、设置、检查更新）在 P2 接入。
 */
export const setupMenu = (): void => {
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
