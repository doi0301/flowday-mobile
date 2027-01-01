# Flowday Mobile PWA

Flowday 모바일 전용 경량 앱입니다. 이 앱은 다음 두 가지에만 집중합니다.
- 오늘 목록 확인 + 완료 이벤트 기록
- 퀵캡처 이벤트 기록

이 앱은 로컬 DB에 직접 쓰지 않고 Google Drive appDataFolder 파일(`flowday-latest.json`, `flowday-mobile-inbox.json`)만 사용합니다.

## 사전 준비

1. Google Cloud에서 **웹 애플리케이션 유형** OAuth 클라이언트를 추가로 생성합니다.
2. Authorized JavaScript origins에 실제 호스팅 도메인(예: `https://<user>.github.io`)을 등록합니다.
3. 앱 실행 후 상단 입력란에 해당 웹 Client ID를 저장합니다.

## 로컬 테스트

정적 서버로 실행하세요.

```powershell
cd mobile-pwa
npx serve .
```

또는 아무 정적 서버 도구로 `mobile-pwa` 폴더를 서빙하면 됩니다.

## 배포 (GitHub Pages, 자동)

`master`에 push하면 `.github/workflows/mobile-pwa-deploy.yml`이 자동으로 빌드·배포합니다.
1회성 설정과 확인 절차는 `docs/mobile-deploy.md`를 참고하세요.

## 동작 방식

- 읽기: `flowday-latest.json` 다운로드 후 오늘 날짜 항목만 표시
- 쓰기: 이벤트를 `flowday-mobile-inbox.json`에 append
- append 전 최신 inbox를 다시 읽고 `event_id` 기준 합집합으로 병합
- 오프라인에서는 IndexedDB 대기열에 저장하고 온라인 복귀 시 업로드

## 제한 사항

- 완료/완료취소/내일로 미루기는 지원합니다. 제목·메모·우선순위 편집과 삭제는 지원하지 않습니다.
- 자세한 편집은 데스크톱 앱에서 진행해야 합니다.

## PWA / 오프라인 정책

- 서비스워커는 **앱 셸만 캐시**합니다.
- 데이터(`flowday-latest.json`)는 캐시하지 않습니다.
- 오프라인에서도 캡처 이벤트는 IndexedDB에 저장됩니다.

## iOS Safari 참고

- iOS는 설치 배너가 자동으로 뜨지 않을 수 있습니다.
- Safari 공유 메뉴에서 "홈 화면에 추가"를 사용해야 합니다.
- 백그라운드 동작/캐시 정책이 Android Chrome과 다를 수 있습니다.
