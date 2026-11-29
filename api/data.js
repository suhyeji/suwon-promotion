// Vercel serverless function: fetches the live K리그 schedule (?year=2026|2027) from the
// official K리그 site — 2026은 K리그2, 2027은 K리그1 (수원삼성 승격) and returns aggregated standings + the remaining fixture
// list. All the simulation/magic-number math still runs client-side in
// index.html — this endpoint's only job is "what actually happened / is left".

// 팀 이름은 K리그 공식 API(kleague.com)가 스케줄에 표기하는 이름을 그대로 쓴다 —
// 임의로 풀네임으로 바꿔 부르지 않는다. validTeams는 유효한 팀만 걸러내는
// 화이트리스트 역할만 한다.
// 시즌 전체를 매번 훑어서 지금까지 치른 경기와 남은 경기를 다시 계산한다.
// K리그2는 2월 개막·11월 종료, K리그1은 2027시즌부터 14팀·39라운드로 늘어 12월까지 이어질 수 있다.
const SEASONS = {
  "2026": {
    leagueId: "2",
    months: ["02", "03", "04", "05", "06", "07", "08", "09", "10", "11"],
    validTeams: new Set([
      "경남", "김포", "김해", "대구", "부산", "서울E", "성남", "수원", "수원FC",
      "안산", "용인", "전남", "천안", "충남아산", "충북청주", "파주", "화성"
    ])
  },
  // 2027 K리그1은 14팀. 확정 12팀: 서울, 울산, 대전, 인천, 강원, 전북, 제주,
  // 안양, 포항, 부천(K리그1 잔류)과 수원, 수원FC(K리그2 1·2위 다이렉트 승격).
  // 나머지 2팀: K리그2 플레이오프 승자는 승격, 진 팀은 광주와 승강 플레이오프를
  // 치러 이긴 팀이 올라간다(잔류 또는 승격). 그 팀들의 경기가 빠지지 않도록 아직은
  // 화이트리스트 없이(null) 스케줄에 나오는 팀을 그대로 쓴다. 14팀이 확정되면
  // 여기에 채워 넣는다.
  "2027": {
    leagueId: "1",
    months: ["02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"],
    validTeams: null
  }
};
const DEFAULT_YEAR = "2026";
const EMBLEM_URL = "https://www.kleague.com/assets/images/emblem/emblem_";

async function fetchMonth(leagueId, year, month, debugLog) {
  const res = await fetch("https://www.kleague.com/getScheduleList.do", {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Referer": "https://www.kleague.com/schedule.do?leagueId=" + leagueId,
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
      "Accept-Language": "ko-KR,ko;q=0.9"
    },
    body: JSON.stringify({ leagueId: leagueId, teamId: null, ticketStatus: null, year: year, month: month, ticketYn: null })
  });
  const bodyText = await res.text();
  var json;
  try { json = JSON.parse(bodyText); } catch (e) { json = null; }
  if (debugLog) {
    debugLog.push({
      month: month,
      httpStatus: res.status,
      resultCode: json && json.resultCode,
      listLen: json && json.data && json.data.scheduleList ? json.data.scheduleList.length : 0,
      bodySnippet: json ? undefined : bodyText.slice(0, 300)
    });
  }
  if (!res.ok) throw new Error("kleague.com fetch failed for month " + month + ": " + res.status);
  if (!json) throw new Error("kleague.com returned non-JSON for month " + month + ": " + bodyText.slice(0, 200));
  if (json.resultCode !== "200") throw new Error("kleague.com API error: " + json.resultMsg);
  return json.data.scheduleList;
}

// 경기 종료 직후에는 endYn이 한동안 "N"으로 남아 있어도 gameStatus가 먼저 "FE"로
// 바뀐다. 두 필드를 함께 봐야 끝난 경기를 진행 중으로 잘못 표시하지 않는다.
function isFinished(g) {
  return g.endYn === "Y" || g.gameStatus === "FE";
}

// 종료되지 않은 경기의 킥오프 시각이 이미 지났으면 경기 중으로 보고,
// K리그 공식 홈페이지처럼 현재(잠정) 스코어를 순위표에 그대로 반영한다.
function hasKickedOff(g, now) {
  if (!g.gameDate || !g.gameTime) return false;
  var iso = g.gameDate.replace(/\./g, "-") + "T" + g.gameTime + ":00+09:00"; // KST
  var t = new Date(iso).getTime();
  return !isNaN(t) && now >= t;
}

function buildStandingsAndFixtures(games, now, validTeams) {
  function isValid(name) { return validTeams ? validTeams.has(name) : !!name; }
  const stats = new Map();
  function team(name) {
    if (!stats.has(name)) stats.set(name, { name: name, short: name, gp: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0, recentRaw: [] });
    return stats.get(name);
  }

  var maxRound = 0;
  var totalRounds = 0;
  var live = [];

  // 개막 전(아무 경기도 치르지 않은 상태)에도 순위표·시뮬레이션에 팀이 나오도록
  // 일정에 있는 모든 팀을 0경기로 먼저 등록하고, 전체 라운드 수도 일정에서 구한다.
  games.forEach(function (g) {
    if (!isValid(g.homeTeamName) || !isValid(g.awayTeamName)) return;
    team(g.homeTeamName).emblem = g.homeTeam ? EMBLEM_URL + g.homeTeam + ".png" : null;
    team(g.awayTeamName).emblem = g.awayTeam ? EMBLEM_URL + g.awayTeam + ".png" : null;
    totalRounds = Math.max(totalRounds, g.roundId);
  });

  // 순위표에 반영할 경기: 종료된 경기 + 킥오프가 지났지만 아직 진행 중인 경기(잠정 스코어)
  var counted = games.filter(function (g) {
    return isFinished(g) || (!isFinished(g) && hasKickedOff(g, now));
  });
  // 잔여 대진표: 아직 시작하지 않은 경기만
  var remaining = games.filter(function (g) {
    return !isFinished(g) && !hasKickedOff(g, now);
  });

  counted.forEach(function (g) {
    var hName = g.homeTeamName, aName = g.awayTeamName;
    if (!isValid(hName) || !isValid(aName) || g.homeGoal == null || g.awayGoal == null) return;
    if (isFinished(g)) maxRound = Math.max(maxRound, g.roundId);
    var H = team(hName), A = team(aName);
    var hg = g.homeGoal, ag = g.awayGoal;
    H.gp++; A.gp++;
    H.gf += hg; H.ga += ag; A.gf += ag; A.ga += hg;
    if (hg > ag) { H.w++; H.pts += 3; A.l++; }
    else if (hg < ag) { A.w++; A.pts += 3; H.l++; }
    else { H.d++; A.d++; H.pts += 1; A.pts += 1; }
    if (!isFinished(g)) {
      live.push({ round: g.roundId, home: hName, away: aName, homeGoal: hg, awayGoal: ag });
    }
  });

  // 최근 5경기 폼(승/무/패)은 K리그 공식 순위표처럼 공식 종료된 경기만 날짜순으로
  // 반영한다 — 진행 중인 경기의 잠정 결과는 폼 배지에 넣지 않는다.
  var finished = games
    .filter(function (g) {
      return isFinished(g) && isValid(g.homeTeamName) && isValid(g.awayTeamName) &&
        g.homeGoal != null && g.awayGoal != null;
    })
    .sort(function (a, b) {
      return a.roundId - b.roundId || a.gameDate.localeCompare(b.gameDate);
    });
  finished.forEach(function (g) {
    var H = team(g.homeTeamName), A = team(g.awayTeamName);
    var hg = g.homeGoal, ag = g.awayGoal;
    var hResult = hg > ag ? "W" : (hg < ag ? "L" : "D");
    var aResult = hg > ag ? "L" : (hg < ag ? "W" : "D");
    H.recentRaw.push(hResult);
    A.recentRaw.push(aResult);
  });
  stats.forEach(function (t) {
    t.recent = t.recentRaw.slice(-5);
    delete t.recentRaw;
  });

  var fixtures = remaining
    .filter(function (g) { return isValid(g.homeTeamName) && isValid(g.awayTeamName); })
    .sort(function (a, b) {
      return a.roundId - b.roundId || a.gameDate.localeCompare(b.gameDate);
    })
    .map(function (g) {
      var mmdd = g.gameDate.slice(5).replace(".", "-");
      return [g.roundId, mmdd, g.homeTeamName, g.awayTeamName, g.gameTime || ""];
    });

  return { teams: Array.from(stats.values()), fixtures: fixtures, asOfRound: maxRound, totalRounds: totalRounds, live: live };
}

module.exports = async function handler(req, res) {
  var debug = req.query && req.query.debug;
  var debugLog = debug ? [] : null;
  var year = String((req.query && req.query.year) || DEFAULT_YEAR);
  var season = SEASONS[year];
  if (!season) {
    res.status(400).json({ error: "지원하지 않는 연도입니다: " + year });
    return;
  }
  try {
    var monthLists = await Promise.all(season.months.map(function (m) { return fetchMonth(season.leagueId, year, m, debugLog); }));
    var byId = new Map();
    monthLists.flat().forEach(function (g) { byId.set(g.gameId, g); });
    var games = Array.from(byId.values());

    var now = Date.now();
    var result = buildStandingsAndFixtures(games, now, season.validTeams);

    if (debug) {
      var finishedSample = games.filter(isFinished)[0];
      debugLog.push({
        gamesTotal: games.length,
        finishedCount: games.filter(isFinished).length,
        remainingCount: games.filter(function (g) { return !isFinished(g); }).length,
        liveCount: result.live.length,
        sample: finishedSample ? {
          homeTeamName: finishedSample.homeTeamName,
          awayTeamName: finishedSample.awayTeamName,
          endYn: finishedSample.endYn,
          homeGoal: finishedSample.homeGoal,
          awayGoal: finishedSample.awayGoal
        } : null
      });
    }

    // Vercel Functions 응답은 브라우저용 Cache-Control이 아니라 CDN-Cache-Control로
    // 엣지 캐싱을 지시해야 한다 (일반 Cache-Control은 CDN 레이어에 적용되지 않음).
    // 진행 중인 경기가 있으면 30분 캐시로는 잠정 스코어가 너무 오래 묵으니
    // 짧게(60초) 캐시하고, 없으면 K리그 사이트 보호를 위해 30분으로 되돌린다.
    // 다만 "없음"으로 30분 캐시가 걸린 직후에 경기가 킥오프되면, 그 30분 동안
    // 엣지가 "경기 없음" 응답을 계속 내려줘서 새로고침해도 진행중 표시가 하나도
    // 안 뜨는 문제가 생긴다 — 킥오프 예정/직후 30분 구간도 활성 상태로 보고
    // 짧게 캐시해서 이 사각지대를 없앤다.
    var NEAR_KICKOFF_WINDOW = 30 * 60 * 1000;
    var hasNearKickoff = games.some(function (g) {
      if (!g.gameDate || !g.gameTime) return false;
      var iso = g.gameDate.replace(/\./g, "-") + "T" + g.gameTime + ":00+09:00";
      var t = new Date(iso).getTime();
      return !isNaN(t) && Math.abs(now - t) <= NEAR_KICKOFF_WINDOW;
    });
    var hasLive = result.live.length > 0 || hasNearKickoff;
    var sMaxAge = hasLive ? 60 : 1800;
    var swr = hasLive ? 120 : 3600;
    res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    res.setHeader("CDN-Cache-Control", "public, s-maxage=" + sMaxAge + ", stale-while-revalidate=" + swr);
    res.status(200).json(Object.assign({
      year: Number(year),
      teams: result.teams,
      fixtures: result.fixtures,
      asOfRound: result.asOfRound,
      totalRounds: result.totalRounds,
      live: result.live,
      fetchedAt: new Date().toISOString()
    }, debug ? { debug: debugLog } : {}));
  } catch (err) {
    res.status(502).json(Object.assign(
      { error: String(err && err.message || err) },
      debug ? { debug: debugLog } : {}
    ));
  }
};

// 선수 기록(api/players.js)도 같은 시즌 설정(연도 → 리그)을 쓴다.
module.exports.SEASONS = SEASONS;
module.exports.DEFAULT_YEAR = DEFAULT_YEAR;
module.exports.EMBLEM_URL = EMBLEM_URL;
module.exports.fetchMonth = fetchMonth;
module.exports.isFinished = isFinished;
