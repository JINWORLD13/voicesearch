import { useEffect, useRef, useState } from "react";
import { requestVoice, streamSearch } from "./api";
import type { Source } from "./api";
import Dashboard from "./Dashboard";
import "./App.css";

type Phase = "idle" | "searching" | "answering" | "done";
type VoiceState = "idle" | "loading" | "playing";

// Web Speech API는 크롬 계열에만 있고 공식 타입 정의도 없어서 any로 다룬다
const SpeechRecognitionImpl =
  (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

const EXAMPLE_QUESTIONS = [
  "요즘 개봉한 영화 중에 뭐가 볼만해?",
  "2026년 최저시급 얼마야?",
  "전기차 보조금 올해 어떻게 바뀌었어?",
];

const DOUBLE_CLICK_MS = 400;

export default function App() {
  const [view, setView] = useState<"search" | "dashboard">("search");
  const [query, setQuery] = useState("");
  const [listening, setListening] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [sources, setSources] = useState<Source[]>([]);
  const [answer, setAnswer] = useState("");
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [voiceState, setVoiceState] = useState<VoiceState>("idle");
  const [voiceEngine, setVoiceEngine] = useState<"elevenlabs" | "browser" | null>(null);

  // 음성 인식 콜백 안에서 불려도 안전하게, 검색 중복 실행은 ref로 막는다.
  // 진행 중인 검색이 있으면 그 검색을 끊는 스위치가 들어 있다(없으면 null).
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchStartedAtRef = useRef(0);
  const recognitionRef = useRef<any>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  // 음성 합성은 몇 초씩 걸린다. 그 사이 사용자가 정지를 누르거나 새 검색을 시작하면,
  // 뒤늦게 도착한 "이전 답변"의 오디오가 새 화면 위에서 멋대로 재생된다 — 게다가 정지
  // 버튼은 phase === "done"에서만 보여서 멈출 방법도 없다. 그래서 요청마다 세대 번호를
  // 붙여 두고, 세대가 바뀐 뒤 도착한 응답은 재생하지 않고 버린다. 요청 자체도 끊는다.
  const voiceGenRef = useRef(0);
  const voiceAbortRef = useRef<AbortController | null>(null);

  async function search(raw: string) {
    const question = raw.trim();
    if (!question || searchAbortRef.current) return;
    const controller = new AbortController();
    searchAbortRef.current = controller;
    searchStartedAtRef.current = Date.now();

    stopVoice();
    setQuery(question);
    setPhase("searching");
    setSources([]);
    setAnswer("");
    setElapsedMs(null);
    setError(null);

    let received = false; // 답변 글자를 하나라도 받았는가
    try {
      // done/error 없이 스트림이 끝나는 경우(서버 재시작, 프록시 타임아웃 등)를
      // 구분하기 위한 플래그. 없으면 phase가 "answering"에 영영 갇혀 검색 버튼이
      // 비활성인 채로 굳는다 — 새로고침 말고는 복구 방법이 없다.
      let settled = false;
      await streamSearch(question, (event) => {
        switch (event.type) {
          case "sources":
            setSources(event.sources);
            setPhase("answering");
            break;
          case "delta":
            // 내장 검색 경로는 출처가 답변 뒤에 오므로, 첫 델타가 오면
            // "찾는 중" 표시를 걷고 답변 단계로 넘어간다
            setPhase("answering");
            setAnswer((prev) => prev + event.text);
            received = true;
            break;
          case "done":
            setElapsedMs(event.elapsedMs);
            setPhase("done");
            settled = true;
            break;
          case "error":
            setError(event.message);
            setPhase("idle");
            settled = true;
            break;
        }
      }, controller.signal);
      if (!settled) {
        setError("연결이 중간에 끊겼어요. 다시 시도해주세요.");
        setPhase("idle");
      }
    } catch (e) {
      if (controller.signal.aborted) {
        // 사용자가 직접 멈춘 것이라 오류가 아니다. 이미 받은 답이 있으면 거기까지는
        // 남겨서 읽거나 들을 수 있게 하고, 없으면 처음 화면으로 돌아간다.
        setPhase(received ? "done" : "idle");
      } else {
        // fetch의 네트워크 실패는 TypeError로 오고 문구가 브라우저마다 다른 영어다
        // ("Failed to fetch", "Load failed"). 그대로 보여주면 무슨 일인지 알 수 없다.
        const offline = e instanceof TypeError || !(e instanceof Error);
        setError(offline ? "서버에 연결하지 못했어요. 잠시 후 다시 시도해주세요." : e.message);
        setPhase("idle");
      }
    } finally {
      searchAbortRef.current = null;
    }
  }

  // 검색을 그만둔다. 연결을 끊으면 서버도 대기열에서 빠지고 외부 AI 호출을 취소한다.
  function cancelSearch() {
    // "중지"는 "검색"이 있던 자리에 나타난다. 검색을 빠르게 두 번 누르면 두 번째 클릭이
    // 방금 시작한 검색을 멈춰 버리므로, 시작 직후의 클릭은 실수로 본다.
    if (Date.now() - searchStartedAtRef.current < DOUBLE_CLICK_MS) return;
    searchAbortRef.current?.abort();
  }

  // 화면이 사라질 때 밖에 걸어 둔 것들을 전부 거둔다. React는 상태만 치워 줄 뿐,
  // 흐르던 응답·재생 중인 소리·켜진 마이크는 우리가 끄지 않으면 계속 돈다.
  // 아래 ref들은 DOM 노드가 아니라 "지금 진행 중인 것"을 가리킨다. 정리할 때 필요한 건
  // 처음 값이 아니라 그 순간의 최신 값이므로, 정리 함수 안에서 .current를 읽는 게 맞다.
  useEffect(() => {
    return () => {
      searchAbortRef.current?.abort();
      recognitionRef.current?.abort();
      // oxlint-disable-next-line react-hooks/exhaustive-deps
      voiceGenRef.current++;
      voiceAbortRef.current?.abort();
      if (audioRef.current) {
        audioRef.current.pause();
        URL.revokeObjectURL(audioRef.current.src);
      }
      speechSynthesis.cancel();
    };
  }, []);

  function toggleListening() {
    if (listening) {
      // stop()은 "말이 끝났다"로 처리돼 마지막 결과를 isFinal로 한 번 더 내보낸다.
      // 그러면 취소하려고 누른 버튼이 오히려 검색을 실행시킨다. abort()는 결과 없이 끊는다.
      recognitionRef.current?.abort();
      return;
    }

    const rec = new SpeechRecognitionImpl();
    rec.lang = "ko-KR";
    rec.interimResults = true; // 말하는 중간 결과도 받아서 입력창에 실시간으로 보여준다

    rec.onresult = (event: any) => {
      const transcript = Array.from(event.results)
        .map((r: any) => r[0].transcript)
        .join("");
      setQuery(transcript);
      // 말이 끝났다고 판단되면 버튼을 다시 누를 필요 없이 바로 검색한다
      if (event.results[event.results.length - 1].isFinal) {
        search(transcript);
      }
    };
    rec.onend = () => setListening(false);
    rec.onerror = (event: any) => {
      setListening(false);
      if (event.error === "not-allowed") {
        setError("마이크 권한을 허용해주세요.");
      } else if (event.error !== "no-speech" && event.error !== "aborted") {
        setError("음성 인식에 실패했습니다. 다시 시도해주세요.");
      }
    };

    recognitionRef.current = rec;
    setError(null);
    setListening(true);
    rec.start();
  }

  async function toggleVoice() {
    if (voiceState === "playing") {
      stopVoice();
      return;
    }
    const gen = ++voiceGenRef.current;
    const controller = new AbortController();
    voiceAbortRef.current = controller;
    setVoiceState("loading");

    const blob = await requestVoice(answer, controller.signal);
    // 기다리는 동안 정지했거나 새 검색이 시작됐으면 이 응답은 이미 남의 것이다
    if (gen !== voiceGenRef.current) return;

    // 재생이 끝났다는 알림은 늦게 올 수 있다(정지를 누르면 취소 이벤트가 뒤늦게 온다).
    // 그 사이 다음 재생이 시작됐으면, 옛 알림이 새 재생의 버튼 상태를 되돌리면 안 된다.
    const settle = () => {
      if (gen === voiceGenRef.current) setVoiceState("idle");
    };

    if (blob) {
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audioRef.current = audio;
      // 재생이 끝나든 실패하든(손상된 응답, 자동재생 차단 등) blob URL을 회수하고
      // 버튼 상태를 되돌린다. 안 하면 "정지" 상태로 고착되고 URL이 누수된다.
      const cleanup = () => {
        URL.revokeObjectURL(url);
        settle();
      };
      audio.onended = cleanup;
      audio.onerror = cleanup;
      setVoiceEngine("elevenlabs");
      setVoiceState("playing");
      audio.play().catch(cleanup);
    } else {
      // 서버에 ElevenLabs 키가 없거나 호출이 실패한 경우.
      // 데모가 끊기지 않게 브라우저 내장 음성으로 대신 읽는다.
      const utter = new SpeechSynthesisUtterance(answer.replace(/\s*\[\d+\]/g, ""));
      utter.lang = "ko-KR";
      utter.onend = settle;
      // onend만 달면 합성이 실패했을 때(음성 없음, 권한 등) 버튼이 "정지"에 고착된다
      utter.onerror = settle;
      setVoiceEngine("browser");
      setVoiceState("playing");
      speechSynthesis.speak(utter);
    }
  }

  function stopVoice() {
    // 아직 안 돌아온 음성 요청이 있으면 그 결과를 무효로 만들고 요청도 끊는다
    voiceGenRef.current++;
    voiceAbortRef.current?.abort();
    voiceAbortRef.current = null;
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      // onended가 안 불린 채 멈추는 경로라, blob URL을 여기서 회수한다(이중 회수는 무해)
      URL.revokeObjectURL(audio.src);
      audioRef.current = null;
    }
    speechSynthesis.cancel();
    setVoiceState("idle");
  }

  return (
    <div className="app">
      <nav className="tabs">
        <span className="brand">VoiceSearch</span>
        <div className="tab-btns">
          <button className={view === "search" ? "active" : ""} onClick={() => setView("search")}>
            검색
          </button>
          <button className={view === "dashboard" ? "active" : ""} onClick={() => setView("dashboard")}>
            대시보드
          </button>
        </div>
      </nav>

      {/* 탭을 바꿔도 폴링/부하 주입 상태가 유지되도록 언마운트 대신 숨김 처리 */}
      <div style={{ display: view === "dashboard" ? "block" : "none" }}>
        <Dashboard />
      </div>

      {view === "search" && (
        <>
          <header className="header">
            <h1>VoiceSearch</h1>
            <p className="tagline">말로 물어보면, 웹을 찾아서 읽어주는 검색</p>
          </header>

      <form
        className="search-box"
        onSubmit={(e) => {
          e.preventDefault();
          search(query);
        }}
      >
        <input
          className="search-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={listening ? "듣고 있어요, 말씀하세요" : "질문을 입력하거나 마이크를 눌러 말해보세요"}
        />
        {SpeechRecognitionImpl && (
          <button
            type="button"
            className={`mic-btn${listening ? " listening" : ""}`}
            onClick={toggleListening}
            aria-label={listening ? "음성 인식 중지" : "음성으로 검색"}
          >
            <MicIcon />
          </button>
        )}
        {phase === "searching" || phase === "answering" ? (
          // 답이 늦어질 때(외부 AI가 느리면 수십 초) 기다리는 것 말고 할 수 있는 일을 준다
          <button key="stop" className="submit-btn stop" type="button" onClick={cancelSearch}>
            중지
          </button>
        ) : (
          <button key="submit" className="submit-btn" type="submit">
            검색
          </button>
        )}
      </form>

      {!SpeechRecognitionImpl && (
        <p className="hint">이 브라우저는 음성 인식이 안 돼요. 크롬에서 열면 마이크로 검색할 수 있어요.</p>
      )}

      {error && <div className="error-banner">{error}</div>}

      {/* 에러 배너가 떠 있는데 예시 질문까지 같이 뜨면 "실패했다"인지 "아직 시작 안 했다"인지 알 수 없다 */}
      {phase === "idle" && !error && (
        <div className="examples">
          {EXAMPLE_QUESTIONS.map((q) => (
            <button key={q} className="example-chip" onClick={() => search(q)}>
              {q}
            </button>
          ))}
        </div>
      )}

      {phase === "searching" && <p className="status">웹에서 찾는 중</p>}

      {sources.length > 0 && (
        <section className="sources">
          <h2>출처</h2>
          <ul>
            {sources.map((s) => {
              // 내장 검색 경로는 제목이 곧 도메인이라, 같은 값을 두 줄로
              // 반복하지 않게 메타 줄에서 뺀다
              const meta = [s.domain !== s.title ? s.domain : null, s.publishedDate]
                .filter(Boolean)
                .join(" · ");
              return (
                <li key={s.index}>
                  <a href={s.url} target="_blank" rel="noreferrer" className="source-card">
                    <span className="source-index">{s.index}</span>
                    <span className="source-body">
                      <span className="source-title">{s.title}</span>
                      {meta && <span className="source-meta">{meta}</span>}
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* phase === "done"도 조건에 넣는다. 답변이 빈 채로 끝나면(모델이 아무것도 못 냈을 때)
          예전엔 답변도 소요 시간도 에러도 없는 빈 화면이 남아, 사용자가 뭘 기다려야 할지 몰랐다 */}
      {(answer || phase === "answering" || phase === "done") && (
        <section className="answer">
          <p className="answer-text">
            {answer || (phase === "done" ? "답변을 만들지 못했어요. 질문을 바꿔서 다시 시도해주세요." : "")}
            {phase === "answering" && <span className="cursor" />}
          </p>
          {phase === "done" && (
            <div className="answer-footer">
              {/* 빈 답변에 "읽어주기"를 붙여봐야 읽을 게 없다 */}
              {answer.trim() && (
                <button
                  className="voice-btn"
                  onClick={toggleVoice}
                  disabled={voiceState === "loading"}
                >
                  {voiceState === "idle" && "읽어주기"}
                  {voiceState === "loading" && "음성 만드는 중"}
                  {voiceState === "playing" && "정지"}
                </button>
              )}
              {voiceState === "playing" && voiceEngine === "browser" && (
                <span className="voice-note">브라우저 내장 음성으로 읽는 중</span>
              )}
              {elapsedMs !== null && <span className="elapsed">{(elapsedMs / 1000).toFixed(1)}초</span>}
            </div>
          )}
        </section>
      )}
        </>
      )}
    </div>
  );
}

function MicIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
      <path d="M12 15a3.5 3.5 0 0 0 3.5-3.5v-6a3.5 3.5 0 1 0-7 0v6A3.5 3.5 0 0 0 12 15z" />
      <path d="M18.5 11.5a6.5 6.5 0 0 1-13 0H4a8 8 0 0 0 7 7.94V22h2v-2.56a8 8 0 0 0 7-7.94h-1.5z" />
    </svg>
  );
}
