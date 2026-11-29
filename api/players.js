// Vercel serverless function: K리그 공식 홈페이지(kleague.com)의 선수 기록 순위를
// 가져온다 (?year=2026|2027&type=GOAL|ASSIST|...). kleague.com은 기록 종류마다
// 그 기록 기준 상위 30명만 돌려주므로, 정렬 기준을 바꾸면 그 종류로 다시 요청한다.

const { SEASONS, DEFAULT_YEAR, EMBLEM_URL } = require("./data.js");

// kleague.com recordType 중 화면에서 쓰는 것만 허용한다.
const RECORD_TYPES = new Set(["GOAL", "ASSIST", "AP", "GAMECNT", "ST", "FC", "WARN", "OUT"]);
const PLAYER_IMG_HOST = "https://d2tfp74nsbbrkr.cloudfront.net";

module.exports = async function handler(req, res) {
  var year = String((req.query && req.query.year) || DEFAULT_YEAR);
  var type = String((req.query && req.query.type) || "GOAL");
  var season = SEASONS[year];
  if (!season) {
    res.status(400).json({ error: "지원하지 않는 연도입니다: " + year });
    return;
  }
  if (!RECORD_TYPES.has(type)) {
    res.status(400).json({ error: "지원하지 않는 기록 종류입니다: " + type });
    return;
  }
  try {
    var r = await fetch("https://www.kleague.com/record/rankSort.do", {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Referer": "https://www.kleague.com/record/player.do",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
        "Accept-Language": "ko-KR,ko;q=0.9"
      },
      body: JSON.stringify({ year: year, leagueId: season.leagueId, recordType: type })
    });
    var bodyText = await r.text();
    if (!r.ok) throw new Error("kleague.com fetch failed: " + r.status);
    var json;
    try { json = JSON.parse(bodyText); } catch (e) { throw new Error("kleague.com returned non-JSON: " + bodyText.slice(0, 200)); }
    if (json.resultCode !== "200") throw new Error("kleague.com API error: " + json.resultMsg);

    var players = (json.data.list || []).map(function (p) {
      return {
        rank: p.rank,
        name: p.name,
        playerId: p.playerId,
        team: p.teamName,
        img: p.img1 ? PLAYER_IMG_HOST + p.img1 : null,
        emblem: p.teamId ? EMBLEM_URL + p.teamId + ".png" : null,
        goal: p.goalQty,
        assist: p.assistQty,
        ap: p.apQty,
        games: p.gameQty,
        shots: p.stQty,
        fouls: p.foQty,
        warn: p.warnQty,
        out: p.exitQty
      };
    });

    // 선수 기록은 경기가 끝난 뒤에만 바뀌므로 순위 데이터처럼 30분 엣지 캐시
    res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
    res.setHeader("CDN-Cache-Control", "public, s-maxage=1800, stale-while-revalidate=3600");
    res.status(200).json({ year: Number(year), type: type, players: players, fetchedAt: new Date().toISOString() });
  } catch (err) {
    res.status(502).json({ error: String(err && err.message || err) });
  }
};
