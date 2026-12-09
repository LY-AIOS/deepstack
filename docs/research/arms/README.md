# v0.3.13 消融臂定义

本目录保存 A/B/D 小切片中 **D 臂**相对 B 臂的可复现补丁；A/B 分别对应 `main@2e20cf1` 与 `research@1705e15` 的 `skills/` 树，不在此重复。

## D = B + 按需复杂任务指导

在 B（20 个技能文件）上应用 `D.patch`：

```bash
git checkout research/v0313-doc-subtraction
git apply docs/research/arms/D.patch
```

补丁只做两件事：

1. 新增 `skills/deepstack/references/feature.md`，内容逐字取自 `main:skills/deepstack/playbooks/feature.md`；
2. 在 `skills/deepstack/SKILL.md` 的「执行清单」增加 `feature` 指针，并做三处非语义压缩以满足 5632 字节预算。

结果：21 个技能文件，router 5625 bytes。五字段块未改动；不新增 Skill、Hook、脚本或依赖。

## 统一 tree 哈希

```js
// node tools/tree-hash.mjs skills
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const root = process.argv[2] || "skills";
const files = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else files.push(path.relative(root, full).split(path.sep).join("/"));
  }
})(root);
files.sort();
const hash = crypto.createHash("sha256");
for (const rel of files) {
  hash.update(rel);
  hash.update("\0");
  hash.update(fs.readFileSync(path.join(root, rel)));
  hash.update("\0");
}
console.log(files.length, hash.digest("hex"));
```

本轮结果：

| 臂 | 文件数 | tree SHA-256 |
|---|---:|---|
| A | 28 | `39ee128da5cdb09d6dc8b065cf24b6f39209e5536c0791aba0fec2d98a1c09c7` |
| B | 20 | `3b55b4f80be6796205d129997ef8efcda94b6dde4bc73ff095fd3aed0f0e8fa8` |
| D | 21 | `a958af88d0296f0c2ccd6f3c7931d576fddf128c9d048cfdf33921769703ecea` |
