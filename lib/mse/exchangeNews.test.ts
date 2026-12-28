import assert from "node:assert/strict";
import { test } from "node:test";
import { articleSlug, parseArticlePage, parseNewsPage } from "./exchangeNews";

/**
 * The newsroom of the site the exchange launched in autumn 2026, as its pages
 * are laid out: the newest story on a card of its own with the date last, and
 * the rest with the date ahead of the headline.
 */
const lead = `
  <a href="/news/12-dugaar-saryn-28-ny-odriin-ariljaany-medee">
    <div><img alt="12 ДУГААР САРЫН 28-НЫ ӨДРИЙН АРИЛЖААНЫ МЭДЭЭ" src="/a.jpg"/><span>Зах зээл</span></div>
    <div><span>Шинэ мэдээ</span>
      <h3>12 ДУГААР САРЫН 28-НЫ ӨДРИЙН АРИЛЖААНЫ МЭДЭЭ</h3>
      <p>Энэ өдөр нийт 19,986,431,258 төгрөгийн арилжаа зохион байгууллаа.</p>
      <p>2026 оны 12 сарын 28</p></div>
  </a>`;
const rest = `
  <a href="/news/doloo-khonogiin-ariljaany-toim-medee2">
    <div><img alt="ДОЛОО ХОНОГИЙН АРИЛЖААНЫ ТОЙМ МЭДЭЭ" src="/b.jpg"/><span>Зах зээл</span></div>
    <div><p>2026 оны 12 сарын 25</p>
      <div><h3>ДОЛОО ХОНОГИЙН АРИЛЖААНЫ ТОЙМ МЭДЭЭ</h3><p>Энэ 7 хоногт нийт 136,595,959,752 төгрөг.</p></div></div>
  </a>
  <a href="https://mse.mn/news/nogoon-bond">
    <div><img alt="&quot;НОГООН БОНД&quot; ТӨЛӨГДЛӨӨ" src="/c.jpg"/></div>
    <div><p>2026 оны 1 сарын 5</p><div><h3>"НОГООН БОНД" ТӨЛӨГДЛӨӨ</h3></div></div>
  </a>`;
const page = `<html><body><nav><a href="/news">Мэдээ</a><a href="/trade">Арилжаа</a></nav>
  <main>${lead}${rest}</main><a href="mailto:info@mse.mn">info@mse.mn</a></body></html>`;

test("each card gives its headline, standfirst, day and address", () => {
  assert.deepEqual(parseNewsPage(page), [
    {
      title: "12 ДУГААР САРЫН 28-НЫ ӨДРИЙН АРИЛЖААНЫ МЭДЭЭ",
      description: "Энэ өдөр нийт 19,986,431,258 төгрөгийн арилжаа зохион байгууллаа.",
      date: "2026-12-28",
      url: "https://mse.mn/news/12-dugaar-saryn-28-ny-odriin-ariljaany-medee",
    },
    {
      title: "ДОЛОО ХОНОГИЙН АРИЛЖААНЫ ТОЙМ МЭДЭЭ",
      description: "Энэ 7 хоногт нийт 136,595,959,752 төгрөг.",
      date: "2026-12-25",
      url: "https://mse.mn/news/doloo-khonogiin-ariljaany-toim-medee2",
    },
    {
      title: '"НОГООН БОНД" ТӨЛӨГДЛӨӨ',
      description: "",
      date: "2026-01-05",
      url: "https://mse.mn/news/nogoon-bond",
    },
  ]);
});

test("a page with no stories on it reads as none, not as something else", () => {
  assert.deepEqual(parseNewsPage('<main><a href="/news">Мэдээ</a></main>'), []);
});

test("an article is its headline, its day and its body", () => {
  const article = parseArticlePage(
    `<body><main><main>
      <a href="/news">Бусад мэдээ</a><div>Зах зээл</div>
      <h1>ДОЛОО ХОНОГИЙН АРИЛЖААНЫ ТОЙМ МЭДЭЭ</h1>
      <div><div>2026-12-25</div></div>
      <p>Энэ 7 хоногт нийт 136,595,959,752 төгрөгийн арилжаа.</p>
      <div>
        <p>Нийт <strong>5</strong> удаагийн арилжаа.</p>
        <p><strong>1. ХУВЬЦААНЫ АРИЛЖАА</strong></p>
        <div><table><tbody>
          <tr><th><p>№</p></th><th><p>Симбол</p></th></tr>
          <tr><td><p>1</p></td><td><p>INV</p></td></tr>
        </tbody></table></div>
        <ul><li><p>Нүүрсний арилжаа</p></li></ul>
      </div>
    </main></main></body>`,
    "doloo-khonogiin-ariljaany-toim-medee2",
  );
  assert.deepEqual(article, {
    id: "doloo-khonogiin-ariljaany-toim-medee2",
    title: "ДОЛОО ХОНОГИЙН АРИЛЖААНЫ ТОЙМ МЭДЭЭ",
    date: "2026-12-25",
    url: "https://mse.mn/news/doloo-khonogiin-ariljaany-toim-medee2",
    body: [
      { kind: "p", text: "Нийт 5 удаагийн арилжаа." },
      { kind: "p", text: "1. ХУВЬЦААНЫ АРИЛЖАА" },
      { kind: "table", rows: [["№", "Симбол"], ["1", "INV"]] },
      { kind: "li", text: "Нүүрсний арилжаа" },
    ],
  });
});

test("the old site's numbered addresses name nothing any more", () => {
  assert.equal(articleSlug("https://mse.mn/news/14850"), null);
  assert.equal(articleSlug("https://www.mse.mn/news/tulbur-tulugduj-duuslaa"), "tulbur-tulugduj-duuslaa");
  assert.equal(articleSlug("https://news.mn/news/something"), null);
  assert.equal(articleSlug("https://mse.mn/news"), null);
});
