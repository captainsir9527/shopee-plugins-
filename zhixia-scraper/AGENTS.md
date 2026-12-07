# 知虾采集 Agent 调用说明

项目入口为 `main_scraper.py`，支持印尼和菲律宾 Shopee 商品。运行环境为有桌面会话的 Windows，需安装 Python 3.10+ 和 Google Chrome。首次安装见 [README.md](README.md)。操作命令用项目的 `.venv\Scripts\python.exe`，Windows 双击入口供人工使用。

## 执行流程

1. 核对用户指定的站点、商品链接和输出位置。将本批链接放进 `inputs/批次名.txt`，每行一个完整商品页地址，UTF-8。保留用户已有的输入文件。
2. 先用 `--check-links` 核对链接、站点与唯一商品数，发现输入错误时根据原始链接修正。单站任务加 `--site id` 或 `--site ph`，混合批次保留默认 `auto`。
3. 用户要求实际采集时，移除 `--check-links` 后用相同参数运行。按批次指定输出目录，等待同一个进程完成。需要登录、账号权限或安全验证时，引导用户操作弹出的 Chrome 窗口。由用户输入凭据和完成验证。避免读取或传输浏览器资料、密码、Cookie 和登录快照。
4. 核对本次新生成的 Excel。用“商品基础信息”的站点和商品标识对照本批输入，并查看“抓取状态”“异常原因”。用“销售数据概览”的“日销明细行数”检查有明细的商品。缺项保留空白，部分成功和失败单独统计。

```powershell
.\.venv\Scripts\python.exe -B main_scraper.py --url-file .\inputs\batch.txt --check-links
.\.venv\Scripts\python.exe -B main_scraper.py --url-file .\inputs\batch.txt --output-dir .\outputs\batch
```

`--check-links` 返回 `0` 表示链接校验通过。实际采集返回 `0` 表示工作簿已导出，仍需逐项核对状态。输入失败、首页等待超时或全批失败返回非零。遇到单项失败时可用单独的输入文件补采，保留先前结果。控制台中打印的输出路径对应本次文件。

## 文件和验证

- 提交代码、说明、依赖和注释版 `.example` 模板。实际链接清单放入 `inputs/` 或默认 `urls_id.txt` 和 `urls_ph.txt`，采集结果放入 `outputs/` 或用户指定的本地目录。
- 测试使用 `.\.venv\Scripts\python.exe -B -m unittest -v test_scraper.py`。离线测试通过后，如需验收真实采集，使用用户授权的链接和可进行人工登录的桌面会话。
