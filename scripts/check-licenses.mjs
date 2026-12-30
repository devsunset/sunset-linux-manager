// 콘솔 npm 의존성 라이선스가 MIT/Apache-2.0 계열인지 검사합니다
// (상용 판매 안전 기준). package-lock.json의 라이선스 필드를 기준으로
// 하며, 라이선스를 확인할 수 없는 의존성은 통과가 아니라 실패로
// 처리합니다. Go 의존성은 scripts/check-go-licenses.sh가 검사하고,
// 정책과 기록은 docs/licenses.md를 참고하세요.
import { readFileSync } from "node:fs";
const allowed = [/MIT/, /Apache-2\.0/, /ISC/, /BSD/, /0BSD/, /Unlicense/, /CC0/, /BlueOak/, /Python-2\.0/];
const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
const packages = lock.packages ?? {};
let checked = 0;
let bad = 0;
for (const [path, entry] of Object.entries(packages)) {
  if (!path) continue; // 루트 패키지
  if (entry.link) continue; // 워크스페이스 링크(자체 코드)
  if (entry.dev) continue; // 개발 전용 의존성은 배포물에 들어가지 않음
  checked += 1;
  const id = `${path.replace(/^.*node_modules\//, "")}@${entry.version ?? "?"}`;
  const value = typeof entry.license === "string" ? entry.license : "";
  if (!value) {
    console.log(`라이선스 누락(실패): ${id}`);
    bad += 1;
  } else if (!allowed.some((re) => re.test(value))) {
    console.log(`확인 필요: ${id} license=${value}`);
    bad += 1;
  }
}
console.log(`의존성 ${checked}개 검사, 실패 ${bad}개`);
process.exit(bad > 0 ? 1 : 0);
