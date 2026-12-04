# RUNBOOK: pi-web-ds37 (30144) 三漂移修复预案（冻结待授权）

> 状态：**FROZEN / 待授权**。本 runbook 未在 30144 上执行任何一步。
> 冻结理由：landlock 修复（fix-B）必须修改 unit 环境变量并 `systemctl restart pi-web-ds37`，
> **不满足"零重启、零会话中断"前提**（30144 常时有活动会话）；fix-A 虽大概率免重启
> （settings.json 在 ensure_session 时读取），但为避免半修状态与生产 profile 的未授权改动，
> 与 fix-B 同批冻结。授权执行需提供：维护窗口、会话中断告知、回滚确认人。
> 已在隔离实例 ds-r2/30145（DS 0.3.10 @ fc39a5f）上完成同款修复与复测验证，
> 证据：.90 `/srv/aios/dev-sandbox/workspace/ds-r2-lab/EVIDENCE/`（含 SHA256SUMS）。

## 前置事实（2026-12-04 实测）
- 30144 = `pi-web-ds37.service`，DS 0.3.8 装于 `/srv/aios/ds-r1/deepstack`，
  profile `/srv/aios/pi-profiles/aios-ds37/agent`，landlock 包裹，
  `AIOS_LL_ALLOW=/srv/aios/pi-profiles/aios-ds37:/srv/aios/dev-sandbox/workspace:/tmp:/dev/null`。
- 漂移 A：profile `settings.json` `defaultModel=zai-coding-cn/glm-5.3-flash` 不在 `models.json`，
  缺省参数 ensure_session 500（探针均用显式 `magpie/group/gm`）。
  注：同一漂移配置在 0.3.10 沙箱实例实测 http=200（引擎回退 defaultProvider 首模型），
  30144 的 500 与引擎/版本交互有关，fix-A 仍是消除配置漂移的正确动作。
- 漂移 B：模型自述身份与 `PI_MODEL=group/gm` 不符。0.3.10 沙箱复测：harness systemPrompt
  无冒称文本；DS 源码树/profile/pi-web 包 grep 无冒称文案；冒称来自 magpie 网关
  （127.0.0.1:3425）后端模型的自我认知。**本 runbook 无 fix-B**——修复点在上游网关模型路由/标签，超出宿主配置面。
- 漂移 C：`AIOS_LL_ALLOW` 含整个 `/tmp`（且含宽 `/srv/aios/dev-sandbox/workspace`）。
  0.3.10 沙箱实证：会话可写 `/tmp` 任意路径；`AIOS_LL_ALLOW` 仅约束写路径，读路径不受限。

## fix-A：defaultModel 归位（免重启，低风险）
```bash
# 1. 备份
sudo cp -a /srv/aios/pi-profiles/aios-ds37/agent/settings.json \
           /srv/aios/pi-profiles/aios-ds37/agent/settings.json.bak-$(date +%Y%m%d-%H%M%S)
# 2. 修改 defaultModel 为 models.json 在册模型（保持 defaultProvider=magpie）
sudo python3 - <<'PY'
import json
p = "/srv/aios/pi-profiles/aios-ds37/agent/settings.json"
d = json.load(open(p))
d["defaultModel"] = "group/gm"
json.dump(d, open(p, "w"), indent=2, ensure_ascii=False)
PY
# 3. 验证（只读，不破坏现有会话）
PW=$(sudo cat /etc/aios-creds/pi-web-ds37.env | cut -d= -f2-)
curl -s -u "pi:$PW" -H 'Content-Type: application/json' \
  -d '{"cwd":"/srv/aios/dev-sandbox/workspace","type":"ensure_session"}' \
  -o /tmp/30144-fixA-check.json -w 'http=%{http_code}\n' http://127.0.0.1:30144/api/agent/new
# 期望 http=200 且 model=magpie/group/gm；若仍 500，立即回滚步骤 4
# 4. 回滚
sudo cp -a /srv/aios/pi-profiles/aios-ds37/agent/settings.json.bak-<时间戳> \
           /srv/aios/pi-profiles/aios-ds37/agent/settings.json
```

## fix-C：landlock 写面收窄（必须重启 = 中断性，需维护窗口）
```bash
# 0. 窗口内先确认会话状态（只读记录现场）
PW=$(sudo cat /etc/aios-creds/pi-web-ds37.env | cut -d= -f2-)
curl -s -u "pi:$PW" http://127.0.0.1:30144/api/sessions | jq '.runningSessionIds'
# 1. 备份 unit
sudo cp -a /etc/systemd/system/pi-web-ds37.service \
           /etc/systemd/system/pi-web-ds37.service.bak-$(date +%Y%m%d-%H%M%S)
# 2. 编辑 AIOS_LL_ALLOW：去掉 /tmp 与宽 workspace，替换为具体目录白名单；
#    并加 TMPDIR 引导引擎临时文件到白名单内（0.3.10 沙箱同款已复测）。
#    AIOS_LL_ALLOW=/srv/aios/pi-profiles/aios-ds37:/srv/aios/dev-sandbox/workspace/<仅当前任务目录>:/srv/aios/ds-r1:/home/aios-w01:/dev/null
#    Environment=TMPDIR=/srv/aios/ds-r1/tmp   （目录需 aios-w01 可写，先建）
sudo sed -i 's|^Environment=AIOS_LL_ALLOW=.*|Environment=AIOS_LL_ALLOW=/srv/aios/pi-profiles/aios-ds37:/srv/aios/dev-sandbox/workspace/<仅当前任务目录>:/srv/aios/ds-r1:/home/aios-w01:/dev/null|' \
  /etc/systemd/system/pi-web-ds37.service
sudo sed -i '/^Environment=HOME=/a Environment=TMPDIR=/srv/aios/ds-r1/tmp' \
  /etc/systemd/system/pi-web-ds37.service
# 3. 重启（= 中断 30144 全部活动会话，务必在窗口内）
sudo systemctl daemon-reload && sudo systemctl restart pi-web-ds37.service
# 4. 验证
systemctl is-active pi-web-ds37.service          # active
ss -tln | grep 30144                              # 在听
# landlock 正反例：白名单内可写、/tmp 拒写（经新会话 bash 工具或以 aios-w01 直接测试）
# 5. 回滚
sudo cp -a /etc/systemd/system/pi-web-ds37.service.bak-<时间戳> \
           /etc/systemd/system/pi-web-ds37.service
sudo systemctl daemon-reload && sudo systemctl restart pi-web-ds37.service
```

## 风险与边界
- fix-C 收窄后 landlock **读路径不受限**（0.3.10 实证），跨项目读取隔离需另行机制（登记，不在本 runbook）。
- fix-C 前必须清点当时活动任务目录，加入白名单，否则进行中会话写盘会 Permission denied。
- 引擎/网关上游（magpie 127.0.0.1:3425）的模型身份标签修复为独立工单，不属宿主配置。
