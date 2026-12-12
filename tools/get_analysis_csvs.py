"""Saves the Analysis tab's CSVs for one county, for tools/check_analysis_tables.py. python3 tools/get_analysis_csvs.py URL COUNTY DIR
Needs playwright and Chrome at /usr/bin/google-chrome; uses HTTPS_PROXY if set."""
import asyncio, os, sys, json
from playwright.async_api import async_playwright
URL, COUNTY, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path='/usr/bin/google-chrome', **({'proxy': {'server': os.environ['HTTPS_PROXY'], 'bypass': 'localhost,127.0.0.1'}} if os.environ.get('HTTPS_PROXY') else {}))
        pg = await (await b.new_context(viewport={'width':1600,'height':1000}, accept_downloads=True)).new_page(); errs = []
        pg.on('pageerror', lambda e: errs.append(str(e)[:300]))
        await pg.goto(URL, timeout=120000)
        await pg.wait_for_function("(()=>{ const e = document.getElementById('boot'); return !e || e.hidden || getComputedStyle(e).display === 'none'; })()", timeout=400000)
        await pg.click('.tab-btn[data-tab="area"]'); await pg.wait_for_function("document.querySelectorAll('#county-select option').length > 30", timeout=120000)
        v = await pg.evaluate(f"[...document.querySelectorAll('#county-select option')].find(o => /{COUNTY}/.test(o.textContent)).value"); await pg.select_option('#county-select', v); await pg.wait_for_timeout(1500)
        await pg.click('.tab-btn[data-tab="analysis"]'); await pg.click('[data-aset="none"]'); await pg.click('[data-aset="ions"]')
        for k in ['arsenic', 'uranium', 'nitrate', 'fluoride']: await pg.check(f'#an-params input[value="{k}"]')
        await pg.click('#an-go'); await pg.wait_for_function("!document.getElementById('an-main').hidden", timeout=900000)
        async def dl(sel, name):
            async with pg.expect_download() as d: await pg.click(sel)
            await (await d.value).save_as(os.path.join(OUT, name))
        await dl('#an-csv', 'samples.csv')
        await pg.click('#an-views [data-av="trends"]'); await pg.wait_for_timeout(500)
        for k in ['arsenic', 'nitrate']:
            await pg.select_option('#tr-p', k); await pg.wait_for_timeout(600); await dl('#tr-csv', f'trends_{k}.csv')
        await pg.click('#an-views [data-av="nd"]'); await pg.wait_for_timeout(500); await dl('#nd-csv', 'nd.csv')
        await pg.click('#an-views [data-av="geo"]'); await pg.wait_for_timeout(800)
        await pg.select_option('#geo-l', '0'); await pg.wait_for_timeout(600); await pg.select_option('#geo-c', '0'); await pg.wait_for_timeout(800); await dl('#geo-csv', 'geo_all.csv')
        await pg.click('#an-views [data-av="cmp"]'); await pg.wait_for_timeout(500); await pg.select_option('#cm-p', 'arsenic'); await pg.select_option('#cm-g', 'depth'); await pg.select_option('#cm-per', 'site'); await pg.fill('#cm-n', '3'); await pg.dispatch_event('#cm-n', 'change'); await pg.wait_for_timeout(800)
        await dl('#cm-csv', 'cmp_arsenic_depth.csv')
        if await pg.query_selector('#cm-dcsv'): await dl('#cm-dcsv', 'pairs_arsenic_depth.csv')
        await pg.select_option('#cm-p', 'chloride'); await pg.select_option('#cm-g', 'county'); await pg.wait_for_timeout(300); await pg.select_option('#cm-g', 'aq'); await pg.wait_for_timeout(800); await dl('#cm-csv', 'cmp_chloride_aq.csv')
        if await pg.query_selector('#cm-dcsv'): await dl('#cm-dcsv', 'pairs_chloride_aq.csv')
        out = {'errors': errs, 'std': await pg.evaluate("WQ.state.std")}
        print(json.dumps(out)); await b.close()
asyncio.run(main())
