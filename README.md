# 快速选图 QuickPhotoCull

打开本地照片文件夹，在两张可联动缩放的大图之间检查清晰度和构图。最右侧显示后续最多五张照片，可点击任一张直接跳转。

| 默认键位 | 操作 |
| --- | --- |
| `Ctrl` + `O` | 打开照片文件夹 |
| `←` / `→` | 上一张 / 下一张 |
| `Z` | 将当前右图移入回收站或废纸篓 |
| `X` | 切换当前右图的收藏状态 |
| `0`–`9` | 将当前右图原样复制到相应分组 |

通过工具栏打开快捷键设置，可重新绑定通用操作。左侧选择输出根目录，为数字填写文件夹名并保存。对同一张照片连续按多个数字，每个分组都会获得一份独立副本。应用支持 JPEG、PNG、WebP 和 BMP，照片和设置都存放在本机。

## 下载

从仓库的 **Releases** 下载与你的设备对应的版本。

| 设备 | 文件 |
| --- | --- |
| Windows x64 | `QuickPhotoCull-1.0.1-win-x64.exe` |
| Mac（Apple Silicon） | `QuickPhotoCull-1.0.1-mac-arm64.dmg` |
| Mac（Intel） | `QuickPhotoCull-1.0.1-mac-x64.dmg` |

发布附有 `SHA256SUMS.txt`，用于校验下载。macOS 包采用临时签名，适用于本地验证和分发。Apple 公证与 Windows 发布者签名需配置各平台的发布证书。

## 本地开发与打包

使用 Node.js 24 或更新版本。

```sh
npm ci
npm test
npm run dev
```

开发版首次启动时，Electron 会下载当前平台的运行时。`npm run dist:win` 在 Windows 构建 x64 安装程序。macOS 上使用 `npm run dist:mac -- --arm64` 或 `npm run dist:mac -- --x64`。安装包写入 `release/`。仓库中的发布工作流在各对应平台构建，推送与 `package.json` 版本相同的 `v` 标签时发布安装包。

完整行为见 [产品规格](SPEC.md)。
