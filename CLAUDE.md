# streaming-recorder
Chrome 확장. 탭의 스트리밍 영상·음성을 원본 압축 상태로 받아 재인코딩 없이 병합 저장. 현재 릴리스 1.0.10.

## 규칙
- 내부 원본·병합본 자동 삭제 금지. 삭제는 사용자가 관리 화면에서 녹화별로 직접.
- 녹화·병합·저장 중인 세션은 건드리지 않음. 저장 실패 시 원본 유지.
- 재개 전 git status와 최신 zip 버전으로 작업 트리·릴리스 상태 먼저 확인.
- 쿠키·토큰 읽기, 원격 전송, 페이지 주소를 파일명·로그에 남기기 금지.
- "실제 확인"은 테스트 통과가 아니라 실제 브라우저 녹화 파일로 확인한 것.

## 검증
- node tests/automation.cjs · disk.cjs · bridge.cjs · offscreen.cjs · capture.cjs · filename.mjs · popup.mjs · storage-cleanup.mjs · storage-page.mjs · test_timestamp_repair.mjs · timeline.mjs
  (타임스탬프·timeline 테스트는 work/tools/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe 필요)
- 릴리스 zip: node tools/package.mjs → dist/streaming-recorder-<버전>.zip (원본 대조 검증 포함)
