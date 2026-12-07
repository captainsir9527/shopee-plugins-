# 知虾 Shopee 印尼与菲律宾商品采集

在 Chrome 中打开知虾（猛拉），按 Shopee 商品链接逐个查询，导出一个 Excel。工作簿包含商品基础信息、销售数据概览及采集到的近 30 天日销明细。需要自己的知虾账号，以及目标站点的数据访问权限。

## 第一次使用

1. 下载仓库并解压。准备 Windows、Python 3.10 或以上版本，以及 Google Chrome。
2. 在项目文件夹打开 PowerShell，依次运行下面两行。若电脑用 `py` 启动 Python，把第一行的 `python` 换成 `py -3`。

   ```powershell
   python -m venv .venv
   .\.venv\Scripts\python.exe -m pip install -r requirements.txt
   ```

3. 做印尼站时，把 `urls_id.txt.example` 复制为 `urls_id.txt`。做菲律宾站时，把 `urls_ph.txt.example` 复制为 `urls_ph.txt`。用记事本打开复制后的文件，每行粘贴一个完整商品链接并以 UTF-8 保存。两站都要采就准备两个文件，单站只准备对应文件即可。若资源管理器隐藏扩展名，先打开“查看 → 显示 → 文件扩展名”，确认文件名使用 `.txt` 结尾。
4. 双击 `启动采集.bat`。Chrome 弹出后，在该窗口自行登录并完成页面要求的安全验证。首页有约 3 分钟等待时间，登录后脚本自动继续。
5. 从项目的 `outputs` 文件夹打开最新的 `知虾抓取结果_站点_时间戳.xlsx`，查看“抓取状态”和“异常原因”。采到的印尼金额使用 IDR，菲律宾金额使用 PHP，人民币参考价单列。金额沿用页面值。

### 商品链接格式

支持 `https://shopee.co.id/product/店铺ID/商品ID`、`https://shopee.ph/product/店铺ID/商品ID`，以及以 `-i.店铺ID.商品ID` 结尾的商品页链接。短链接请先在浏览器里打开，再复制跳转后的完整商品页地址。空行和以 `#` 开头的行会跳过。相同站点、店铺和商品的重复链接只处理一次。

## 命令行

以下命令在项目目录的 PowerShell 中运行。

```powershell
# 检查默认链接文件，验证站点和去重
.\.venv\Scripts\python.exe -B main_scraper.py --check-links

# 只采菲律宾站，默认读取 urls_ph.txt
.\.venv\Scripts\python.exe -B main_scraper.py --site ph

# 指定一个可混放印尼和菲律宾链接的文件，并自选输出文件夹
.\.venv\Scripts\python.exe -B main_scraper.py --url-file .\inputs\batch.txt --output-dir .\outputs\batch

# 首次登录时也可单独运行，先确认一个站点
.\.venv\Scripts\python.exe -B save_auth.py --site ph
```

| 参数 | 用法 |
| --- | --- |
| `--site auto\|id\|ph` | 默认 `auto` 按链接切换站点并读取两个默认文件中存在的文件。`id` 只采印尼，`ph` 只采菲律宾，指定单站时会校验链接是否属于该站。 |
| `--url-file 文件 [文件 …]` | 自选一个或多个 UTF-8 链接文件，替代默认输入。文件名有空格时加引号。 |
| `--output-dir 目录` | 指定 Excel 保存目录，默认 `outputs`。输入、输出的相对路径都按项目目录解析。 |
| `--check-links` | 仅检查输入和去重，无需打开浏览器，执行成功也不会生成工作簿。 |

## 登录和结果

- Chrome 使用项目专用的浏览器资料，默认保存在 `%LOCALAPPDATA%\zhixia-shopee-collector\chrome`。登录由使用者在 Chrome 完成，资料由 Chrome 保存在本机。会话过期后重新登录。同一台电脑一次运行一个本项目入口，避免两个进程占用同一个浏览器资料目录。
- 首页登录或安全验证超时后，重跑命令并及时处理页面提示。商品详情出现验证时，在同一浏览器窗口手动完成。已经超时的商品可另建链接文件单独重跑。
- “部分成功”表示基础信息已确认，销售概览或日销明细有缺项。全批均未采到可确认的数据时，命令以失败退出，并且没有新 Excel。查看最新文件的时间戳，避免把旧批次当成本次结果。
- “找不到 Chrome”时检查 Google Chrome 是否已安装。“缺少模块”时回到项目目录，用步骤 2 的项目 Python 安装依赖。

## Agent 调用与本地验证

Agent 从 [AGENTS.md](AGENTS.md) 获取调用命令、人工登录边界和结果验收规则。离线测试使用模拟页面和工作簿数据。

```powershell
.\.venv\Scripts\python.exe -B -m unittest -v test_scraper.py
```
