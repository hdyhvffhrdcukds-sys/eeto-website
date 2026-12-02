// 관리자 화면 원본(admin-page.source.txt)을 라이선스 서버가 내줄 수 있는 모듈(src/admin-page.js)로 바꾼다.
// 원본을 .html로 두지 않는 까닭: 이 저장소는 홈페이지로도 공개되므로, .html이면 홈페이지 주소에서 관리자 화면이 열린다.
// 사용: node build-admin-page.mjs        (검사: node build-admin-page.mjs --check)
import { readFileSync, writeFileSync } from 'node:fs';
const html = readFileSync(new URL('./admin-page.source.txt', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const module = '// license-server/admin-page.source.txt에서 만든 파일이다. 직접 고치지 말고 원본을 고친 뒤 `node build-admin-page.mjs`를 실행한다.\nexport default ' + JSON.stringify(html) + ';\n';
const target = new URL('./src/admin-page.js', import.meta.url);
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8').replace(/\r\n/g, '\n') !== module) { console.error('FAIL src/admin-page.js가 admin-page.source.txt와 다릅니다. node build-admin-page.mjs를 실행하세요.'); process.exit(1); }
  console.log('PASS admin page module matches its source');
} else { writeFileSync(target, module); console.log('wrote src/admin-page.js'); }
