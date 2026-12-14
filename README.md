# 输入框工具收纳 · dsh-composer-tray

把输入框底部工具行里的插件按钮收进一个可展开的小托盘：插件装得再多，输入框也只占一行。

```
收起            [ + ] [ 权限 ] [ 计划 ] [ ⌃ ]
点开             [ + ] [ 权限 ] [ 计划 ] [ ⌄ ]
                           ┌──────────────────────────┐
                           │ [Scoundrel] [越狱] [提示词]│
                           │ [对比] [Windows]          │
                           └──────────────────────────┘
```

## 它做什么

- 在 `conversation.input.left`（输入框左侧控制位）**最前面**注册一枚小箭头（不显示数量、不加角标）。
- 该位置后面注册的**所有**插件按钮都被收纳：收起时隐藏，展开时在一个按实际尺寸排布的浮层里显示。
- 之后新装的插件只要把按钮注册到同一个位置，就会自动被收纳，不需要改这个插件。
- 顶部工具行本身（`+`、权限、计划、模型、发送）不动。
- **首次安装后默认展开一次**（让人看见按钮去哪了），之后记住你的选择（`localStorage` 键 `dsh-composer-tray/open`），默认收起。
- 被收纳的按钮里只要有一个开关是「开」的状态（`aria-pressed` / `aria-checked` / `data-state`），箭头右下角会亮一个小圆点——收起开关不能丢掉「它开着」这个信息。
- 点击外部、按 `Esc`、切换会话时自动收起。

## 为什么这样实现

- 被收纳的按钮是**别的插件的 React 子树**。把它们的 DOM 节点搬进托盘会让 React 的树和真实 DOM 脱节（下一次兄弟节点增删就会抛 `NotFoundError`），所以这里**从不移动节点**：
  - 收起：只给这些条目写 `display: none`；
  - 展开：只写内联几何属性（`position / left / bottom / visibility`）。
  - 写入前先**快照**这些元素原有的内联样式，关闭/卸载时原值还回去（不是清空），所以插件自己写在根元素上的 `position: relative` 之类不会被破坏。
- 这些条目是兄弟节点而不是托盘的子节点，没法交给 flex 容器排版，所以用一个极小的流式算法：同一帧内先临时绝对定位 + 隐藏来量出原始尺寸（不会闪屏），再按卡片可用宽度分行放进托盘矩形。面板宽度最多到卡片宽度，单条比上限宽时面板会跟着变宽（不会把按钮挤出面板）。
- 浮层用绝对定位挂在输入框卡片内，和官方模型/权限菜单同一套做法，因此不需要 portal；本插件不使用 `position: fixed`。
- 主题色全部取自 DSH 主题变量（`--dsw-*`），亮/暗色跟随主题。

## 安装与启用

插件以本地目录形式装在 `%USERPROFILE%\.dsh\profiles\web`（Web / 桌面客户端都读这个 profile；`headless`、`tui` 等其它 profile 各自独立）：

```powershell
# 在 DSH 里用 Plugin Manager 安装（推荐）：install_bundle，目标为
#   link:C:\Users\<你>\Documents\deepseek-harness\default-workspace\plugins\dsh-composer-tray
# 或手工在 profile 的 package.json 里加依赖并放到 dsh.profile.bundles
```

装好后**刷新页面**（客户端模块在页面加载时注入）。安装后如果某个按钮没有被收纳，见下面的限制。

## 限制

- **只收纳 `conversation.input.left`**。输入框其他位置（`conversation.input.right`、`.activity`、模型位）的控件不受影响，也不会被收纳。
- 托盘条目必须排在所有被收纳条目的**前面**（默认 `order: -1000000`）。如果以后有插件用了更小的 `order`，它的按钮会排在托盘前面而不会被收纳——这时把本插件的 `order` 再调小即可（行配置 `config.order`）。
- 一个插件条目如果自己渲染了多个并列的根元素，这些元素会各自成为托盘里的一个格子。
- 不支持键盘方向键在托盘内巡航；`Esc` 可关闭。
- 极端窄窗口下托盘会向左靠齐卡片边缘，格子可能压到左侧控件上方。

## 卸载

移除 bundle 即恢复原状：卸载时插件把写入过的内联样式**按原值**还回去（`display / position / left / bottom / visibility / margin` 等），按钮回到原来的位置和原来的样式。

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 半边：无需运行，占位以便 Client 半边随 profile 加载 |
| `client.js` | 全部实现：注册托盘条目、收纳、量测布局、收起/展开 |
| `cordis.patch.yml` | 插入 `composer-tray` 行 |
| `locale/en.json`、`locale/zh.json` | Plugin Manager 显示用的标题/说明与托盘文案 |
| `icon.svg` | 插件列表图标 |
