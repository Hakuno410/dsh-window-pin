# 窗口置顶 / Window pin

![会话标题栏里的图钉按钮](preview.svg)

把 DSH 桌面版窗口钉在所有窗口最上层——和微信标题栏那个图钉是一个意思。

## 怎么用

会话标题栏右侧（时间表、终端、子代理那排图标里）多一个图钉按钮：

- **点一下** → 窗口保持最前，即使点到别的程序，DSH 也不会被盖住。图钉变成实心、染成主题色。
- **再点一下** → 取消置顶，图钉恢复空心。

鼠标悬停会显示当前动作（「置顶窗口」/「取消置顶」）。切换失败时按钮会弹回原状态，提示里说明失败。

状态会被记住：置顶后重启 DSH，窗口会自动恢复置顶。

## 给 agent 的入口

同一个开关也开成了工具 `window_pin`：

```text
window_pin(action="pin")     # 置顶
window_pin(action="unpin")   # 取消
window_pin(action="toggle")  # 翻转
window_pin(action="status")  # 只读当前状态
```

UI 按钮和工具走的是同一套 Host 方法，不存在两套逻辑。

## 实现与限制

- **只在 Windows 桌面版生效。** 判断依据是宿主进程平台；其他平台按钮自动隐藏，工具会回一句「仅 Windows 可用」。
- 桌面壳自己没提供窗口层的 seat（titleBarOverlay 只有系统按钮），所以置顶通过 `user32!SetWindowPos` 直接做：插件启动一个常驻的 PowerShell 子进程（`helper.ps1`），把 P/Invoke 表编译一次并保持热态，之后每次切换是**几毫秒**。
- 首次点击（或第一次打开会话）会有一次约 1.5 秒的暖机，因为要起 PowerShell 并编译 P/Invoke；之后就快了。
- 窗口是按「属于 DSH 桌面壳进程的最大可见顶层窗口」认的。多开 DSH 时，认的是最大的那个窗口。
- 取消置顶用的是 `HWND_NOTOPMOST`，不会动窗口原有位置和焦点（`SWP_NOACTIVATE`）。
- 状态保存在 `~/.dsh/window-pin/state.json`。

## 卸载

在「插件」里移除本包即可；常驻的 PowerShell 子进程会随插件 dispose 一起退出。
