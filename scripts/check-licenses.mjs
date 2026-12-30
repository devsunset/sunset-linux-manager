// 의존성 라이선스가 MIT/Apache-2.0 계열인지 검사합니다(상용 판매 안전 기준).
import { execSync } from "node:child_process";
const allowed = [/MIT/, /Apache-2\.0/, /ISC/, /BSD/, /0BSD/, /Unlicense/, /CC0/, /BlueOak/, /Python-2\.0/];
let tree;
try {
  tree = JSON.parse(execSync("npm ls --all --json --omit=dev", { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
} catch (e) {
  tree = JSON.parse(e.stdout.toString());
}
const seen = new Map();
function walk(node) {
  if (!node || typeof node !== "object") return;
  for (const [name, dep] of Object.entries(node.dependencies ?? {})) {
    if (dep.version) seen.set(`${name}@${dep.version}`, dep);
    walk(dep);
  }
}
walk(tree);
let bad = 0;
for (const [id, dep] of seen) {
  const lic = dep.license ?? "";
  // npm ls가 라이선스를 안 주는 경우 package.json을 직접 읽습니다.
  let value = lic;
  if (!value && dep.path) {
    try {
      const pkg = JSON.parse(execSync(`cat ${JSON.stringify(dep.path + "/package.json")}`, { encoding: "utf8" }));
      value = typeof pkg.license === "string" ? pkg.license : (pkg.licenses?.map((l) => l.type).join(" OR ") ?? "");
    } catch { value = ""; }
  }
  if (value && !allowed.some((re) => re.test(value))) {
    console.log(`확인 필요: ${id} license=${value}`);
    bad += 1;
  }
}
console.log(`의존성 ${seen.size}개 검사, 확인 필요 ${bad}개`);
process.exit(bad > 0 ? 1 : 0);
