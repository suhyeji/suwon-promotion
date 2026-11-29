// Vercel serverless function: 팀별 선수 경고·퇴장 누적과 출장정지 예정 경기 (?year=2026|2027).
// 시즌의 끝난 경기마다 K리그 공식 경기 타임라인(matchInfo.do)에서 카드 이벤트를 모아
// 대회요강 출전정지 규정으로 계산한다. 상벌위원회 추가 징계는 이 데이터에 없어 반영하지 못한다.
//
// 대회요강(2026 K리그1·K리그2 제39조 출전정지):
// - 경고누적: 처음 5회, 이후 3회(=8회) 누적 시 다음 1경기, 이후 매 2회(10, 12, …)마다 다음 1경기
// - 경고 2회 퇴장: 다음 1경기. 이 경기의 경고는 누적에 산입하지 않는다.
// - 직접 퇴장(경고 1회 후 직접 퇴장 포함): 다음 2경기. 경고 1회 후 직접 퇴장의 경고는 누적에 산입한다.

const { SEASONS, DEFAULT_YEAR, fetchMonth, isFinished } = require("./data.js");

const SECOND_YELLOW_BAN = 1;
const DIRECT_RED_BAN = 2;
const MATCH_INFO_CONCURRENCY = 8;

// 누적 경고 count에서 출장정지가 걸리는지 (5, 8, 10, 12, …)
function isBanThreshold(count) {
  return count === 5 || (count >= 8 && count % 2 === 0);
}
// count 다음으로 출장정지가 걸리는 누적 경고 수
function nextThreshold(count) {
  if (count < 5) return 5;
  if (count < 8) return 8;
  return count % 2 === 0 ? count + 2 : count + 1;
}

async function fetchMatchEvents(year, g) {
  var res = await fetch("https://www.kleague.com/api/ddf/match/matchInfo.do", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Referer": "https://www.kleague.com/match.do",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
      // 이 헤더가 없으면 선수·팀 이름이 영문으로 온다
      "Accept-Language": "ko-KR,ko;q=0.9"
    },
    body: "year=" + year + "&meetSeq=" + g.meetSeq + "&gameId=" + g.gameId
  });
  if (!res.ok) throw new Error("matchInfo fetch failed for game " + g.gameId + ": " + res.status);
  var json = JSON.parse(await res.text());
  var d = json.data || {};
  return [].concat(d.firstHalf || [], d.secondHalf || [], d.EfirstHalf || [], d.EsecondHalf || []);
}

async function mapLimit(items, limit, fn) {
  var out = new Array(items.length), next = 0;
  async function worker() {
    while (next < items.length) {
      var i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function byDate(a, b) {
  return a.gameDate.localeCompare(b.gameDate) || (a.gameTime || "").localeCompare(b.gameTime || "") || a.roundId - b.roundId;
}

function fixtureInfo(g, teamId) {
  var home = g.homeTeam === teamId;
  return {
    round: g.roundId,
    date: g.gameDate.replace(/\./g, "-"),
    time: g.gameTime || "",
    opponent: home ? g.awayTeamName : g.homeTeamName,
    home: home
  };
}

module.exports = async function handler(req, res) {
  var year = String((req.query && req.query.year) || DEFAULT_YEAR);
  var season = SEASONS[year];
  if (!season) {
    res.status(400).json({ error: "지원하지 않는 연도입니다: " + year });
    return;
  }
  try {
    var monthLists = await Promise.all(season.months.map(function (m) { return fetchMonth(season.leagueId, year, m, null); }));
    var byId = new Map();
    monthLists.flat().forEach(function (g) { byId.set(g.gameId, g); });
    var games = Array.from(byId.values()).filter(function (g) {
      return !season.validTeams || (season.validTeams.has(g.homeTeamName) && season.validTeams.has(g.awayTeamName));
    }).sort(byDate);

    var finished = games.filter(isFinished);
    var eventsByGame = await mapLimit(finished, MATCH_INFO_CONCURRENCY, function (g) { return fetchMatchEvents(year, g); });

    // 팀 이름은 일정 표기(teamId → 이름)를 따른다
    var teamName = {};
    games.forEach(function (g) { teamName[g.homeTeam] = g.homeTeamName; teamName[g.awayTeam] = g.awayTeamName; });

    // 선수별 경기 단위 카드 기록
    var players = new Map(); // playerId → { ..., cards: Map(gameId → {yellow, secondYellow, red}) }
    finished.forEach(function (g, gi) {
      eventsByGame[gi].forEach(function (e) {
        if (e.eventName !== "경고" && e.eventName !== "경고누적" && e.eventName !== "퇴장") return;
        if (!e.playerId || !teamName[e.teamId]) return;
        if (!players.has(e.playerId)) {
          players.set(e.playerId, { playerId: e.playerId, name: e.playerName, backNo: e.backNo, teamId: e.teamId, cards: new Map() });
        }
        var p = players.get(e.playerId);
        p.teamId = e.teamId; // 시즌 중 이적하면 마지막 소속
        var c = p.cards.get(g.gameId) || { yellow: 0, secondYellow: false, red: false };
        if (e.eventName === "경고") c.yellow++;
        else if (e.eventName === "경고누적") c.secondYellow = true;
        else c.red = true;
        p.cards.set(g.gameId, c);
      });
    });

    var result = [];
    players.forEach(function (p) {
      // 출장정지는 그 팀의 다음 리그 경기들에 순서대로 적용된다
      var teamGames = games.filter(function (g) { return g.homeTeam === p.teamId || g.awayTeam === p.teamId; });
      var counted = 0, redCount = 0, pending = 0;
      var served = [];
      teamGames.filter(isFinished).forEach(function (g) {
        if (pending > 0) { pending--; served.push(fixtureInfo(g, p.teamId)); }
        var c = p.cards.get(g.gameId);
        if (!c) return;
        if (c.secondYellow) {
          redCount++;
          pending += SECOND_YELLOW_BAN; // 이 경기의 경고는 누적 제외
        } else {
          for (var k = 0; k < c.yellow; k++) {
            counted++;
            if (isBanThreshold(counted)) pending += 1;
          }
        }
        if (c.red) { redCount++; pending += DIRECT_RED_BAN; }
      });
      var upcoming = teamGames.filter(function (g) { return !isFinished(g); });
      var suspendedFor = upcoming.slice(0, pending).map(function (g) { return fixtureInfo(g, p.teamId); });
      result.push({
        playerId: p.playerId,
        name: p.name,
        backNo: p.backNo,
        team: teamName[p.teamId],
        yellow: counted,
        red: redCount,
        nextThreshold: nextThreshold(counted),
        // 일정에 아직 없는 경기까지 정지가 이어지면(시즌 말·플레이오프) 그 수만큼 남는다
        suspendedFor: suspendedFor,
        suspendedUnscheduled: Math.max(0, pending - suspendedFor.length),
        lastServed: served.length ? served[served.length - 1] : null
      });
    });

    res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    res.setHeader("CDN-Cache-Control", "public, s-maxage=1800, stale-while-revalidate=3600");
    // 진행 중인 경기의 카드는 공식 종료 후에 반영된다 — 화면에 "몇 라운드까지 반영"으로 알린다
    var asOfRound = finished.reduce(function (m, g) { return Math.max(m, g.roundId); }, 0);
    res.status(200).json({ year: Number(year), players: result, gamesScanned: finished.length, asOfRound: asOfRound, fetchedAt: new Date().toISOString() });
  } catch (err) {
    res.status(502).json({ error: String(err && err.message || err) });
  }
};
