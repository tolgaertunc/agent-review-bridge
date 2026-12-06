# Intent review: dış ajanın analizi (kullanıcının yapıştırdığı haliyle, özet)

Kaynak: kullanıcı, `intent-review-prompt.md`'yi başka bir ajana gönderdi ve cevabı bu sohbete yapıştırdı. Aşağıdaki metin, o cevabın madde madde ve aslına sadık bir özeti; asıl metin konuşmada duruyor.

## 0. Zemin
- Ölçümler yalnızca Windows 11'de, tek makinede, iki Desktop uygulaması da kuruluyken yapıldı.
- Analize göre doğrulanmamış varsayımlar:
  - Codex CLI hook'ları çalışıyor mu? Okunmamış bir "1 warning (F2)" var.
  - Desktop hiç kurulu değilken locateCodexCli, install, doctor ve broker'daki "Desktop kapalı" kontrolleri ne yapar?
  - PR 0'daki doğrulamanın nasıl yapılacağı belirsiz.
  - Üst süreç zinciri, Desktop'ın terminal panelinden açılan bir CLI'ı yanlış sınıflandırabilir.
  - macOS'ta aynı kökler ve aynı kilit/kuyruk düzeni var mı?
  - claude -p / codex exec salt okunur izolasyonu hiç ölçülmedi.

## 1. Hedefe ulaşıyor mu? Kısmen.
1. Tek genel ayar yüzünden aynı üreticinin uygulaması ile CLI'ı (Claude App ↔ Claude CLI, Codex App ↔ Codex CLI) eşleşemiyor. Desktop ve CLI'ın bir arada kullanımı da mümkün değil.
2. `codex: "cli"` iken yeni yaratılan her Codex reviewer thread'i kapalı başlıyor; kullanıcı her seferinde elle `codex resume <id>` çalıştırmak zorunda. Plan bunu bir kenar durumu gibi anlatıyor, oysa Claude → Codex CLI için ana akış bu.
3. "Sadece CLI" kullanıcı (Desktop yok) kapsam dışı. Analize göre bridge'in app-server'ı 0.167'yi kullandı, npm CLI 0.174 hiç test edilmedi. Install, doctor ve "Desktop kapalıysa sor" kontrolleri bu kullanıcı için tanımsız.
4. Codex CLI hook desteği doğrulanmadan PR 2'nin ön koşullarından düşmüş.

## 2. Çelişkili kararlar
- a) Ayarın adı (`codex: "cli"`) bir hedef seçimi vaat ediyor, gerçekte yaptığı tek şey "Desktop'ı uyandırma". Uyarı yanlış alarm da verebilir, kaçırma da yapabilir:
  - Kaçırma: thread Desktop'ta sadece okumak için açıldıysa MCP çağrısı yok, yani kanıt da yok.
  - Yanlış alarm: thread CLI'a taşındıktan sonra "en son Desktop'ta görüldü" bilgisi bayat kalır.
  - Desktop modunda uygulama kapalıysa bridge bekleyip soruyor; CLI modunda ise Desktop'ta çalışıp token harcama riskine rağmen beklemiyor.
- b) Chat başına ayarın olmaması sahte bir simetri. Chat başına "en son nereden görüldü" zaten tutuluyor, ama yönlendirmede kullanılmıyor.
  - Claude: PR 0'dan sonra CLI oturumunun doğrulanmış bir host_id'si olmayacak. Bridge, kapalı oturum için `claude --resume` önermesi gerektiğini ayara bakmadan da bilebilir.
  - Codex: Codex CLI'dan çağrı yapan bir chat o anda kesin olarak CLI'da. Global ayar `app` diye o chat'e wake linki atmak gereksiz bir kırılma.
- c) "Şu anki sahip" bilgisi Codex için neredeyse hep "bilinmiyor" olacak.
  - Kırmızı bayrak: "Claude'da ikinci canlı dinleyici reddedilir" kuralı. asyncRewake her turda ve SessionStart'ta yeniden kuruluyor; eski bağlantı henüz kapanmadan yenisi gelirse yeniyi reddetmek oturumu sağır bırakır. Normal davranış devralma (supersede). Ölçmeden ret kuralı koymak erken.

## 3. Daha basit ya da sağlam yol
- a) Kilidi kimin tuttuğu kilidi almadan öğrenilebilir: macOS'ta lsof, Windows'ta Restart Manager (RmGetList). Ama bu belgesiz bir iç ayrıntı ve kontrol ile gönderim arasında yarış durumu (TOCTOU) var. Ancak doctor için bir ipucu olabilir.
- b) Önerilen tasarım: yüzey (CLI ya da Desktop) çağrının kaynağından otomatik çıkarılsın; chat başına bir ayar değil, chat başına gözlenen kaynak.
  - Claude: doğrulanmış host_id yoksa `cd <cwd>; claude --resume <id>`, varsa `claude://`.
  - Codex: thread'in son MCP çağrısı Codex CLI'dan geldiyse wake linki açılmaz.
  - Böylece config ayarı olmadan çoğu eşleşme çalışır.
  - Genel ayar yalnızca belirsiz durum için kalır: "yeni bir Codex reviewer thread'i yaratınca Desktop uyandırılsın mı?" Adı yaptığı işi anlatsın.
  - Pürüzsüz bir CLI reviewer deneyimi asıl PR 3 (headless) ile gelir.

## 4. PR sırası ve riskler
1. PR 0'da doğrulamanın nasıl yapılacağı yazılmamış; yapılabilmesi üst süreç yardımcısına bağlı, o da PR 1'de. Ayrıca mevcut eşlemeler geçersiz sayılırsa gerçek Desktop oturumlarının kendiliğinden yeniden doğrulanması gerekir, yoksa bu bir regresyon olur. hook.mjs de bu env değişkenini okuyor mu, bakılmalı.
2. Desktop'ın terminal panelinden açılan CLI'ın ataları arasında Claude.exe var. Bu yüzden "atalarda Claude.exe var mı" diye değil, MCP sunucusunu doğrudan başlatan binary'nin yolu ve argümanlarıyla bakılmalı.
3. Windows'ta Get-CimInstance 300-800 ms sürüyor. Süreç zinciri MCP sunucusu başlarken bir kez okunmalı; hook'larda ya da her çağrıda okunmamalı.
4. PR 2 öncesi eksikler:
   - Broker'daki "ChatGPT kapalı" kontrolleri ve 6 saatlik takip, CLI modunda `codex resume` bekleyen bir mesajı hata sanmamalı.
   - Desktop'sız kurulum, sürüm farkı ve özel CODEX_HOME / CLAUDE_CONFIG_DIR.
   - CLI kapanınca broker'ın başka sürece devri.
5. macOS hiç ölçülmedi.
6. PR 3:
   - claude -p'nin Windows'ta doğrulanmış bir yazma sandbox'ı yok.
   - Proje klasöründe başlatılırsa projenin .mcp.json, .claude/settings.json, CLAUDE.md ve AGENTS.md dosyaları yüklenebilir. agy gibi boş bir klasörden başlatılmalı ve hangi flag'lerin bunları kapattığı kanıtlanmalı.
   - Abonelikle arka planda otomatik çalıştırma kullanım koşulları ve limitler açısından ayrıca not edilmeli.

## 5. Kullanıcı deneyimi
1. "CLI seçtim ama Desktop çalıştırdı" şaşkınlığı yaşanır; ayarın adı ve açıklaması bunu baştan söylemeli.
2. "Codex'e inceleme istedim, hiçbir şey olmuyor": `codex resume <id>` komutu istek anında, kopyalanabilir şekilde gösterilmeli.
3. `claude --resume`, oturumun proje klasöründe çalıştırılmazsa oturumu bulamaz; komut `cd <proje>` ile birlikte verilmeli. Aynısı codex için de kontrol edilmeli.
4. Desktop kilidi ne zaman bırakıyor, bilinmiyor; "Desktop'ta kapat" talimatı gerçekte uygulamayı tamamen kapatmayı gerektirebilir.
5. config.json yoksa (ENOENT) bu bir hata sayılmamalı. Bozuksa hata açıkça gösterilmeli. İnteraktif CLI ile headless reviewer kavramları ayrı anlatılmalı.

## 6. Doğrulanacak varsayımlar
- P0:
  - PR 0'ın doğrulama mekanizması: üç durum ayrılabiliyor mu (Desktop'ın yerleşik CLI'ı, bağımsız CLI, Desktop terminal panelinden açılan CLI)?
  - Codex CLI hook'ları ne yapıyor ve F2 uyarısı ne?
  - Desktop kilidi ne zaman bırakıyor; R ile geçiş.
- P1:
  - Codex CLI'da bridge araçları otomatik onaylı mı?
  - İzin bekleme bildirimleri CLI'da çalışıyor mu?
  - CLI açıkken wake linkinin Desktop ekranında yaptığı.
  - Aynı Claude oturumunun iki yerde açık olması, compaction sırasında dinleyici.
  - Desktop'sız kurulum.
  - macOS'ta tam bir ölçüm.
- P2: headless izolasyon.
- Kabul ölçütleri:
  - PR 0: Desktop'ın kabuğundan ya da terminal panelinden açılan CLI hiçbir zaman eşlenmez; gerçek Desktop oturumları kendiliğinden yeniden doğrulanır.
  - PR 1: Claude CLI ↔ Codex Desktop uçtan uca çalışır; doğru cwd ile resume komutu verilir; dinleyici yanlışlıkla reddedilmez; ENOENT ve bozuk config doğru işlenir.
  - PR 2: iki yönlü uçtan uca çalışır; wake linki hiç açılmaz; 6 saatlik takip sahte hata vermez; broker devri çalışır; Desktop'sız durumda doğru rehberlik verilir.
  - Platform: "Windows'ta doğrulandı, macOS'ta henüz değil" diye etiketlenir.
