import { Menu, dialog, type MenuItemConstructorOptions } from 'electron'
import { sendCommand } from './commands.js'
import { quitApplication } from './integration.js'
import { checkForUpdates } from './updates.js'

/**
 * 桌面菜单：保留系统编辑/视图/窗口角色，另加会话与设置命令。
 * 命令统一走 renderer 的 onCommand，避免主进程直接操作 Zustand。
 */
export const setupMenu = (): void => {
  const isMac = process.platform === 'darwin'
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: '文件',
      submenu: [
        {
          label: '新建会话',
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            sendCommand('new-chat')
          },
        },
        {
          label: '设置',
          accelerator: 'CmdOrCtrl+,',
          click: () => {
            sendCommand('open-settings')
          },
        },
        { type: 'separator' },
        {
          label: '检查更新',
          click: () => {
            void checkForUpdates(true).then((result) => {
              if (result.ok) {
                return
              }
              void dialog.showMessageBox({
                type: 'info',
                title: 'DeepChat',
                message:
                  result.code === 'unsupported'
                    ? '自动更新仅支持安装版'
                    : `检查更新失败：${result.message ?? '未知错误'}`,
              })
            })
          },
        },
        { type: 'separator' },
        isMac
          ? { role: 'close' }
          : {
              label: '退出',
              accelerator: 'Alt+F4',
              click: quitApplication,
            },
      ],
    },
    { role: 'editMenu' },
    {
      label: '视图',
      submenu: [
        {
          label: '切换侧边栏',
          accelerator: 'CmdOrCtrl+B',
          click: () => {
            sendCommand('toggle-sider')
          },
        },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
