# CLI modu planı

Durum: plan onaylandı. Claude ↔ Codex plan incelemesinden geçti (2026-12-06); bir dış intent review'dan sonra L77/L79'da revize edildi. Henüz kod yazılmadı. Ölçümler [cli-spike.md](cli-spike.md) dosyasında ve yalnızca Windows'ta yapıldı. "Windows'ta doğrulandı" etiketi yalnızca ölçülen akışlar için kullanılır. Henüz ölçülmeyenler, örneğin headless ve Desktop'sız akışlar, ayrıca belirtilir. macOS'ta henüz hiçbir şey ölçülmedi.

## Hedef

agent-review-bridge şu an masaüstü uygulamalarındaki chat'ler arasında çalışıyor: Claude Desktop'ın Code sekmesi, ChatGPT Desktop'taki Codex ve Antigravity App. Kullanıcı CLI'ları da kullanabilmeli: Claude Code CLI ve Codex CLI. Herhangi bir uygulama ya da CLI, herhangi bir uygulama ya da CLI ile eşleşebilmeli, örneğin Claude uygulaması ↔ Codex CLI.

## Ölçümün gösterdikleri

- Bu Windows kurulumunda CLI ve uygulama aynı yerel chat ve config köklerini kullanıyor (`~/.claude`, `~/.codex`). Bridge'in MCP kimliği iki CLI'da da doğru geliyor. Codex CLI'da hook olayları görüldü; hangi hook'ların ne yaptığı ve CLI'ın gösterdiği okunmamış uyarı henüz doğrulanmadı.
- **Claude:**
  - Bridge'in arka plan uyandırması (asyncRewake hook'u) boşta bekleyen bir CLI oturumunu uyandırıyor.
  - Kapalı bir oturuma gelen mesaj bekliyor; oturum `claude --resume <id>` ile açılınca teslim ediliyor.
  - Yani teslim yolu Desktop'takiyle aynı. Fark yalnızca kapalı bir oturumun nasıl açıldığında: `claude://` linki sadece Desktop'ta var.
- **Codex:**
  - Kuyruğa konan mesajı (`thread/queue/add`) o an chat'i tutan taraf çalıştırıyor. Codex bir chat'i aynı anda yalnızca tek bir uygulamaya bırakıyor (per-thread writer lock).
  - CLI açıksa mesajı CLI çalıştırıyor. Kapalıysa mesaj bekliyor ve `codex resume` ile açılınca çalışıyor.
  - Bridge'in kullandığı `codex://threads/wake` linki, CLI kapalıyken mesajı Desktop'ta çalıştırıyor.
  - Bridge kuyruğa verilmiş bir mesajın nerede çalışacağını seçemiyor. Seçebildiği iki şey var: mesajı kuyruğa verip vermemek ve wake linkini açıp açmamak.
- Chat'in CLI'da mı Desktop'ta mı açık olduğu ortam değişkenlerinden, MCP `_meta`'sından ya da "son çağrı nereden geldi" bilgisinden güvenilir şekilde anlaşılamıyor.
- Ölçümde npm Codex CLI 0.174'ün TUI'si kullanıldı, ama bridge'in kendi app-server'ı Desktop'ın 0.167'siydi. Desktop kurulu olmayan bir makinede bridge'in 0.174'e düşmesi ölçülmedi.
- Bulunan hata (bugünkü main'de de var): bir Claude Desktop oturumunun kabuğundan başlatılan CLI, `CLAUDE_CODE_HOST_SESSION_ID`'yi miras alıyor ve bridge bu oturumu yanlış Desktop oturumuyla eşliyor.

## Kararlar

1. **Codex için tek bir genel ayar, adı yaptığı işi anlatıyor:** `config.json` içinde `"codexWake": "auto" | "never"`. Varsayılan `auto`; bu, bugünkü wake davranışının aynen sürmesi demek. Adı kullanıcı onayladı.
   - `never` her thread'e uygulanır: bridge Desktop wake linkini hiç açmaz.
   - Chat başına ayar yok, otomatik "son çağrı nereden" çıkarımı da yok. CLI açıkken eşlik edip kapanan bir oturum kaydı bayat bırakır; o durumda bridge Desktop'ı yine uyandırırdı.
2. **`never`'ın anlamı "Desktop'ı uyandırma"dır, "CLI'da çalıştır" değil:**
   - CLI açıksa mesaj CLI'da çalışır.
   - CLI kapalıysa mesaj bekler.
   - Chat Desktop'ta açıksa mesaj orada çalışabilir. Bu, kullanıcının chat'i orada açmış olmasından da, ayar `auto` iken bridge'in Desktop'ı uyandırmış olmasından da kaynaklanabilir.
   - Bridge mesajı bekletmez. Kanıt varsa "Desktop'ta açık olabilir; gerçek yürütme yeri bilinmiyor" diye uyarır.
   - Bu sınır README'de, ayarın açıklamasında ve uyarı metninde açıkça yazılır.
3. **Claude için ayar yok.** Teslim iki tarafta da aynı. Kapalı bir oturum için:
   - Doğrulanmış bir Desktop eşlemesi varsa `claude://` kullanılır.
   - Yoksa durum "bilinmiyor" sayılır, CLI sayılmaz. Kullanıcıya iki seçenek sunulur: "Claude Desktop'ta şu oturumu aç" ve tırnaklanmış resume komutu, `cd "<proje>"; claude --resume <id>`.
4. **Yeni Codex reviewer (`never` iken ana akış):** Bridge'in yarattığı thread kapalı başlar. Bridge iki yol sunar:
   - İstek anında `cd "<proje>"; codex resume <id>` komutunu kopyalanabilir şekilde verir; mesaj CLI açılınca çalışır.
   - Kullanıcı kendi açtığı bir Codex CLI chat'inde join koduyla katılır.
   Bu terminal adımı sadece ilk eşleşmede gerekir; sonraki turlar açık CLI'a gider. Pürüzsüz yol PR 3'te gelir.
5. **Geçişte mesajlar:** Bridge'in henüz dışarıya vermediği mesajlar yeni ayara göre gider. Verilmiş olanlar tekrar gönderilmez ve yeniden yönlendirilmez. Teslimi süren bir gönderimin hedefi bir kez seçilir.
6. **Config:** `config.json` yoksa varsayılan kullanılır, bu bir hata değil. Bozuk ya da okunamıyorsa bridge sessizce varsayılana dönmez: bilinen son değer korunur ya da görünür bir hata verilir (`bridge_status`, `doctor`).
7. **"Kim açık" bilgisi yalnızca gözlem:** MCP sunucusu başlarken süreç zincirini bir kez okur; doğrudan üst sürecin yoluna ve argümanlarına bakar, atalara bakmaz. Status iki şeyi ayrı gösterir: "en son nereden görüldü" ve "şu anki sahibi". Sahip, kanıt yoksa "bilinmiyor"dur. Bu bilgi teslimi değiştirmez.
8. **Dinleyici:** Bugünkü "yeni olan devralır" davranışı korunur (hook.mjs:438-452). İkinci dinleyiciyi reddetme kuralı yok; aynı oturumun Desktop ve CLI'da eşzamanlı açık olması ölçülene kadar da olmayacak.
9. **Host-id hatası (PR 0):**
   - Host id ancak Claude Desktop'ın kendi kayıtlarında, çağıran session'ı o local_… id'sine bağlayan bir kanıt varsa raporlanır. Üst sürecin yolu bu kanıt sayılmaz.
   - Kanıt yoksa host id raporlanmaz ve otomatik açma kullanılmaz; 3. karardaki iki seçenek sunulur.
   - Mevcut eşlemeler, aynı kanıtla yeniden doğrulanana kadar geçersiz sayılır.

## Sıra (her biri ayrı PR)

- **PR 0: host-id düzeltmesi, main'e.**
  - Önce ölçülecek: Claude Desktop, local_… id'si ile Claude Code session id'sini birbirine bağlayan bir kayıt tutuyor mu?
  - Kontroller: doğru Desktop oturumu; miras alınmış env'le başlatılan CLI; Desktop'ın kendi binary'sinin miras alınmış env'le başka bir session için çalıştırılması; önceden bozulmuş state.
- **PR 1: Claude CLI.** Kapalı oturum yolu (3. karar), gözlem kaydı, config okuma (6. karar), `bridge_status` ve `doctor`.
  - Kabul ölçütleri: Claude CLI ↔ Codex Desktop uçtan uca çalışır (tek seferlik inceleme, `round_of` ve auto mode); compaction sırasında ve tur geçişlerinde dinleyici sağır kalmaz.
- **PR 2: Codex CLI.** `codexWake: "never"` (1, 2 ve 4. kararlar).
  - Kapsama girenler: server.mjs:100'deki ve broker'daki "ChatGPT kapalı / açılsın mı" kapıları; Desktop'sız kurulum (npm launcher'ın AppServer.open'daki spawn ile başlaması, CODEX_HOME, kuyruk API'si, hook trust; install ve doctor Desktop'ı zorunlu tutmaz).
  - Regresyon kontrolü: kuyrukta bekleyen mesaj için queuedAt koruması (broker.mjs:1273, 1297-1299); Desktop kapalıyken watch, limit ve izin bekleme yolları. Kuyruk okunamazsa ya da sonuç bilinmiyorsa ne olacağı ayrı bir politika; takip kapatılmaz.
  - Ön koşullar (elle ya da canlı): Codex CLI hook'larının ne yaptığı ve TUI'daki uyarı; Desktop'ın kilidi ne zaman bıraktığı; Desktop → CLI geçişi (R); bridge araçlarının kullanıcının mevcut izin ve trust ayarlarıyla çağrılabilmesi ve onay beklemenin anlaşılır bildirilmesi. İzinler genişletilmez.
  - Kabul ölçütleri: Claude (uygulama ya da CLI) ↔ Codex CLI iki yönde çalışır; `never` iken hiçbir kod yolu wake linki açmaz; CLI kapanınca broker başka bir sürece devredilir.
- **PR 3: Bridge'in kendi çalıştırdığı reviewer'lar** (`codex exec`, `claude -p`), Claude → Codex CLI'ın pürüzsüz yolu.
  - Boş bir klasörden başlatılır, agy gibi.
  - Kullanıcının ve projenin MCP sunucuları ile hook'lar kapalıdır.
  - İlk çağrıda ve her resume'da salt okunur izinler açıkça verilir.
  - Mevcut headless runner'ın şema ve request_id doğrulaması, timeout, iptal ve hata yolları yeniden kullanılır.
  - Windows'ta `claude -p`'nin yazamadığı gerçek bir araç ve izin denemesiyle gösterilmeden garanti edilmez. Gerekirse yalnızca okuma araçlarıyla sınırlanır ve diff istekte verilir.
  - README'deki kullanım koşulları bölümüne arka planda çalıştırma hakkında bir not eklenir.

## PR 3 ayrıntılı planı

Ölçümler: [cli-spike.md](cli-spike.md), "Headless runs" (H1–H9).

1. **İki yeni reviewer:** `HEADLESS` tablosuna `agy` gibi iki giriş eklenir. Bu girişler `reviewer` parametresinde de değer olarak kullanılır.
   - `codex`: `codex exec`, bridge çalıştırır. `openai` ise ChatGPT Desktop'taki bir chat olarak kalır.
   - `claude-code`: `claude -p`, bridge çalıştırır. `claude` adı Claude oturumlarının endpoint app'i olduğu için kullanılamaz.
   - Runner, claim, timeout, iptal, `request_id` ve şema doğrulaması, conversation'ın saklanması ve resume mevcut koddan aynen gelir. Her girişin yalnız `find`, `prepare` ve `read` fonksiyonları kendine özgüdür.
   - **Runner sözleşmesi genişler:** `prepare` artık `{ args, env }` döndürür. `env`, çocuk sürece eklenecek ve ondan çıkarılacak değişkenlerdir: Claude için `CLAUDECODE`, `CLAUDE_CODE_*` ve `AGENT_REVIEW_BRIDGE_*` çıkarılır, Codex için `GIT_CONFIG_*` eklenir. `run.json` bunu taşır ve `headlessrun.mjs` çocuğun ortamını `process.env` ve bu farktan kurar. Broker'ın kendi `process.env`'i değişmez. agy girişi boş bir fark döndürür.
   - Effort da endpoint'te saklanır ve `startRuns` → `prepare` yoluyla hem ilk koşuya hem resume'a geçer. Auto mode'da eski reviewer endpoint'inin yeniden kullanılıp kullanılmayacağı karşılaştırılırken effort da hesaba katılır; yalnız model değişikliğine bakılmaz.
2. **Codex girişi (H4/H5):** komut boş `runs/work` klasöründe çalışır. Verilen seçenekler:
   - `--ignore-user-config --ignore-rules --skip-git-repo-check`
   - `sandbox_mode="read-only"` (resume'da `-s` olmadığı için hep `-c` ile), `approval_policy="never"` (`sandbox_permissions` dropped while coding: Codex ignores it, see H4), `web_search="disabled"`
   - `--disable` ile apps, plugins, hooks, browser_use, computer_use, image_generation ve multi_agent kapatılır.
   - Cevap `--output-schema` ve `--json` ile alınır.
   - Windows'ta kullanıcının `config.toml`'undaki `[windows] sandbox` değeri aynen geçirilir. Değer yoksa reviewer reddedilir ve kullanıcıya Codex'in Windows sandbox'ını kurması söylenir; sandbox'sız çalışan bir reviewer hiçbir dosyayı okuyamaz.
   - git'in "dubious ownership" hatası için koşunun ortamına `safe.directory=*` eklenir (`GIT_CONFIG_*` ile). Kodlanırken bir koşuyla doğrulanır; işe yaramazsa reviewer metnine yazılır.
   - **Hangi codex:** bugün `locateCodexCli` PATH'ten önce Desktop'ın binary'sini seçiyor (0.167); ölçümler ise npm 0.174 ile yapıldı. Headless koşu aynı bulucuyu kullanır, ama ilk kullanımda `codex exec --help` çıktısında gereken bayrakları arar: `--ignore-user-config`, `--ignore-rules`, `--output-schema`, `--disable`, `--skip-git-repo-check`. Biri eksikse reviewer, hangi binary'nin ve hangi bayrağın eksik olduğunu söyleyerek reddedilir. Eski bir binary'ye sessizce düşülmez.
   - Windows sandbox değeri yalnız Codex'in bilinen değerlerinden biriyse (`elevated`, `unelevated`) geçirilir. Okunamazsa ya da bilinmeyen bir değerse reviewer reddedilir. Bir koşu sandbox yüzünden başarısız olursa izinler gevşetilip tekrar denenmez.
   - **Proje katmanları:** `--ignore-user-config` yalnız `CODEX_HOME/config.toml`'u, `--ignore-rules` yalnız execpolicy dosyalarını atlıyor. Bu yüzden `runs/work` klasörünün gerçek yolunun üstünde bir proje ayar katmanı (`.codex/`, `.claude/`, git kökü) olmadığı kodlanırken doğrulanır; varsa o katman da etkisiz kılınır.
   - Kabul kontrolleri (bir kez, canlı koşuyla): hem ilk koşuda hem resume'da, sahte bir user/proje MCP sunucusu ve hook işaretçisi çalışmamalı; dosya yazma ve shell'den ağ erişimi reddedilmeli. CLI'ın kendi oturum ve auth kayıtlarını yazması bu kontrolün dışında; bu, beklenen davranış olarak not edilir.
3. **Claude girişi (H6/H9):** komut boş `runs/work` klasöründe çalışır. Verilen seçenekler:
   - `--safe-mode --strict-mcp-config --no-chrome --disable-slash-commands`
   - `--permission-mode dontAsk --permission-prompts none`
   - `--tools Read,Grep,Glob` ve `--allowedTools Read,Grep,Glob`
   - Cevap `--output-format json --json-schema` ile alınır.
   - Ortamdan `CLAUDECODE`, `CLAUDE_CODE_*` ve `AGENT_REVIEW_BRIDGE_*` değişkenleri çıkarılır.
   - Shell yok (H7/H8). Bu yüzden:
     - **Değişiklikler eksiksiz bir patch dosyasıyla gider, istek metnine gömülmez.** Mevcut `include_diff` yeterli değil: `pathDiff` patch'i kesiyor, `buildRequest` de boyut sınırında diff'i tamamen çıkarıyor.
       - Server her yol için kesilmemiş bir patch'i (`git diff <base>` ile aynı kapsam) bridge'in veri klasöründe isteğe özel bir dosyaya yazar.
       - İstek, yolu, değişen dosya listesini (status) ve "yeni dosyaları (`??`) doğrudan oku" notunu taşır. Reviewer patch'i Read ile, gerekirse parça parça okur.
       - Patch üretilemezse (git hatası, okunamayan yol) istek gönderilmez ve neden söylenir. Kesilmiş içerikle istek hiç gitmez.
     - Bu kural, gerçek reviewer kümesinde `claude-code` olan her istekte uygulanır: ana reviewer, `also`, auto mode'un elle istenen incelemesi ve `round_of` grubunun hedefleri. Yani server'daki `targets` listesi çözüldükten sonra karar verilir.
     - Reviewer metni "yalnızca dosya okuma araçların var; değişiklikler şu patch dosyasında" der.
     - `claude-code`, every-turn auto mode reviewer'ı ya da onun eki olamaz, çünkü tur incelemesi bir git komutuyla gelir. Bu reddedilir ve nedeni söylenir.
     - Patch dosyaları inceleme kapanınca, koşu klasörleriyle aynı süpürmeyle silinir.
     - Kısa testler: büyük bir diff'te patch dosyası tam ve kesilmemiş olmalı; boyut sınırı istekten diff'i çıkarsa bile patch dosyası kalmalı; `also` ve `round_of` ile gelen `claude-code` da patch almalı; patch üretilemezse istek gönderilmemeli.
   - `--safe-mode` yöneticinin (managed/policy) ayarlarını ve managed plugin hook'larını kapatmaz. Bu README'de belirtilir.
4. **Model ve effort:** iki CLI da model listesi vermiyor.
   - Model olduğu gibi geçirilir; geçersizse koşu CLI'ın hata mesajıyla düşer.
   - Effort bilinen değerlerle doğrulanır: Codex için `-c model_reasoning_effort`, Claude için `--effort`. Endpoint'te `effort` de saklanır.
   - Gemini'nin `pickModel` yolu değişmez.
5. **Metinler:** araç açıklamaları (`REVIEWERS`, `EXTRA`), `doctor` (iki CLI bulunuyor mu; Codex için Windows sandbox ayarı), README (her iki reviewer'ın nasıl çalıştığı ve nasıl açılacağı: `codex resume <id>`, `claude --resume <id>`).
   - Kullanım koşulları paragrafına bir cümle eklenir: bridge'in arka planda çalıştırdığı CLI'lar kullanıcının kendi hesabını ve kotasını kullanır.
6. **Testler (kısa):** test-headless'e iki giriş için `prepare` argümanları (ilk koşu ve resume) ve `read` (cevap, yanlış `request_id`, bozuk çıktı) eklenir. Server tarafında `claude-code`'un every-turn reddi ve zorunlu diff test edilir. Uzun testler en sonda çalışır.
7. **Açık noktalar:** `codex exec` thread'lerinin ChatGPT Desktop listesinde görünüp görünmediği elle bakılacak. macOS ölçülmedi. Windows'ta elevated sandbox'ı kurulu olmayan bir makine denenmedi.

## Kapsam dışı ve açık noktalar

- Antigravity'nin interaktif CLI'ı ertelendi. Gemini'nin bridge'in çalıştırdığı headless yolu (`agy`) zaten var.
- macOS'ta tam bir ölçüm gerekiyor: kökler, süreç zinciri, hook'lar, resume, kilit.
- Elle ölçülecekler: aynı Claude oturumunun iki yerde açık olması; CLI açıkken wake linkinin Desktop ekranında ne yaptığı; izin bekleme ve limit durumları.
- Bir Codex chat'ini dışarıdan kimin tuttuğunu kilidi almadan anlamak (macOS'ta lsof, Windows'ta Restart Manager) ertelendi. Belgesiz bir iç ayrıntı ve yarış durumuna açık; olsa olsa doctor için bir ipucu olur.
