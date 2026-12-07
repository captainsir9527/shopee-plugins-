# Shopee 数据采集工具集

两个面向 Shopee 东南亚站点的本地采集工具。源码公开在本仓库，采集到的数据、账号与登录态一律留在使用者本机，不入库、不上传。

## 包含的工具

| 工具 | 目录 | 形态 | 用途 | 覆盖站点 |
| --- | --- | --- | --- | --- |
| Shopee 详情与差评采集器 v1.7.0 | `shopee-review-collector/` | Chrome 扩展（MV3） | 采集商品描述与 1~3 星文字差评，导出 Excel；支持单品与五站混合批量 | 印尼 / 菲律宾 / 马来 / 越南 / 泰国 |
| 知虾抓取脚本 | `zhixia-scraper/` | Python + Playwright | 按商品链接批量抓知虾的商品基础信息、销售概览、近 30 天日销，导出 Excel | 印尼 / 菲律宾 |

## 快速开始

1. 点仓库右上角 **Code → Download ZIP** 解压；或在 **Releases** 下载独立发行包。
2. **Chrome 扩展**：打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」→ 选择 `shopee-review-collector/`（直接含 `manifest.json` 的那一层）。完整用法见 [扩展说明](shopee-review-collector/README.md)。
3. **知虾脚本**：Windows + Python 3.10+ + Google Chrome；按 [脚本说明](zhixia-scraper/README.md) 建虚拟环境、安装依赖，将 `urls_*.txt.example` 复制为链接清单后双击 `启动采集.bat`。

> 两个工具都使用你自己的浏览器会话：登录与安全验证在弹出窗口中由本人手动完成，仓库不含任何账号、Cookie、登录态或采集结果。

## 目录结构

```
shopee-review-collector/   Chrome 扩展源码，manifest.json 位于该目录根部
zhixia-scraper/            Python 采集脚本、离线测试、链接模板
```

各子目录自带 README、`.gitignore`；知虾脚本另有 [AGENTS.md](zhixia-scraper/AGENTS.md) 说明 Agent 调用方式与人工登录边界。

## 发行包

| 工具 | 发行包 |
| --- | --- |
| Shopee 详情与差评采集器 | `Shopee-Review-Collector-v1.7.0.zip` |
| 知虾抓取脚本 | `Zhixia-Scraper-v3.zip` |

最新版本见 [Releases](https://github.com/captainsir9527/shopee-plugins-/releases)。发行包为独立 zip，内容与仓库源码一致，解压即用；若 Releases 暂不可用，直接用 **Code → Download ZIP** 即可。

> 发行包文件名统一用英文：GitHub 在网页上传附件时会丢弃中文，导致文件名变成乱码。

## 安全与使用边界

- 仓库只放代码、说明与模板；Excel 导出、链接清单、浏览器资料、采集结果均保存在本机，并被子目录的 `.gitignore` 忽略。
- 扩展与脚本不内置账号密码、API Key 或 Cookie；登录与风控验证由使用者在本机完成。
- 采集请控制频率，遵守目标站点与数据平台的使用条款；导出数据仅用于自身运营分析，勿对外分发含他人信息的明细。
- 工具按页面当前结构解析，站点改版可能导致字段变化；异常请看导出文件中的「抓取状态 / 异常原因」。

## 版本

| 工具 | 版本 |
| --- | --- |
| Shopee 详情与差评采集器 | v1.7.0 |
| 知虾抓取脚本 | v3（印尼 / 菲律宾） |
