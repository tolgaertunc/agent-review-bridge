Bir planın "intent review"unu, yani amacına uygunluk incelemesini istiyorum. Plan iki AI ajanı tarafından hazırlandı: Claude Code (Claude) ve Codex (GPT). Ben yönlendirdim ve kararları verdim. Planın tamamı ekteki `cli-plan.md` dosyasında. Kod incelemesi değil: henüz kod yok. Yönü, kararları ve riskleri değerlendirmeni istiyorum. Plan iki AI ajanıyla hazırlandığı için ortak kör noktaları olabilir. Kararları, ölçülmüş gözlemleri ve doğrulanmamış çıkarımları birbirinden ayırarak değerlendir.

**Uygulama nedir?** agent-review-bridge (açık kaynak, MIT, Node.js; Windows ve macOS). Claude Code, Codex ve Gemini'nin birbirlerinin işini incelemesini sağlıyor. Bunu kullanıcının zaten kullandığı masaüstü chat'leri üzerinden yapıyor: Claude Desktop'ın Code sekmesi, ChatGPT Desktop'taki Codex ve Antigravity App. API anahtarı yok, kullanıcının kendi abonelikleri kullanılıyor. Bir ajan iş yazıyor, öbürü inceliyor ve `[APPROVED]` ya da `[CHANGES REQUESTED]` diye cevap veriyor. Cevap çalışan chat'e geri dönüyor; düzeltme döngüsü kendi kendine işliyor.

**Nasıl çalışıyor?**
- Her uygulamaya aynı MCP sunucusu ve hook'lar kuruluyor. Yerel bir broker (`127.0.0.1`, token'lı, bir state dosyası) mesajları tutuyor.
- Chat kimliği host'tan geliyor: Claude'da `CLAUDE_CODE_SESSION_ID`, Codex'te MCP `_meta.threadId`.
- Mesaj teslimi:
  - **Claude'da:** arka planda bekleyen bir hook (asyncRewake) oturumu uyandırıyor.
  - **Codex'te:** bridge, kendi başlattığı özel bir app-server üzerinden `thread/queue/add` ile mesajı ortak kuyruğa koyuyor. Ardından `codex://threads/wake/<id>` linkini açıyor ve ChatGPT Desktop mesajı çalıştırıyor.
- Kapalı bir Claude oturumu `claude://code/continue` ile açılabiliyor; bu link yalnızca Desktop'ta var.
- Gemini, bridge'in kendi çalıştırdığı bir CLI (`agy`) ile, chat açmadan da inceleme yapabiliyor.

**Eklemek istediğimiz özellik: CLI modu.** Kullanıcılar uygulamaların yanında CLI'ları da kullanabilmeli: Claude Code CLI ve Codex CLI. Herhangi bir uygulama ya da CLI, herhangi bir uygulama ya da CLI ile eşleşebilmeli (örneğin Claude uygulaması ↔ Codex CLI). Ölçümlerin özeti planda; kısaca:
- CLI'lar uygulamalarla aynı chat'leri paylaşıyor.
- Claude'un uyandırma yolu CLI'da da çalışıyor.
- Codex'te kuyruğa konan mesajı o an chat'i tutan taraf (CLI ya da Desktop) çalıştırıyor. Kuyruğa verilmiş bir mesajın nerede çalışacağını bridge seçemiyor. Seçebildikleri, mesajı kuyruğa verip vermemek ve Desktop'ı uyandıran linki açıp açmamak.

**Verilen kararlar:**
1. Ayar tek ve genel: `config.json` içinde uygulama başına bir değer, `surface: { claude: app|cli, codex: app|cli }`. Chat başına ayar yok.
2. Ayarı değiştirmek geçişin kendisi. Zaten dışarıya verilmiş mesajlar tekrar gönderilmez.
3. `codex: "cli"` ayarı yalnızca "Desktop'ı uyandırma" anlamına geliyor. Chat Desktop'ta açıksa mesaj orada çalışabilir; bridge mesajı bekletmez, uyarır. CLI'da çalışma garantisi yok.
4. Chat'in CLI'da mı Desktop'ta mı açık olduğu güvenilir şekilde bilinemiyor. Bu bilgi yalnızca gözlem olarak tutulacak; bilinmiyorsa "bilinmiyor" denecek.
5. Bulunan bir hata (yanlış Desktop oturumu eşlemesi) ayrı bir düzeltme olarak önce yapılacak.
6. Bridge'in arka planda kendi çalıştırdığı CLI reviewer'lar (`codex exec`, `claude -p`) en sona bırakıldı.
7. Antigravity'nin interaktif CLI'ı ve macOS ölçümü ertelendi.

**Sorular:**
1. Plan, hedefe ("her uygulama ya da CLI, her uygulama ya da CLI ile") gerçekten ulaşıyor mu? Hedefle plan arasında bir boşluk var mı?
2. Mantıksız, gereksiz karmaşık ya da birbiriyle çelişen bir karar var mı? Özellikle şunlara bak:
   - 3. karar: CLI garantisi olmayan bir "CLI" ayarı.
   - Chat başına ayar olmaması.
   - "Kim açık" bilgisinin yalnızca gözlem olması.
3. Daha basit ya da daha sağlam bir yol var mı? Örneğin chat'i kimin tuttuğunu, onun kilidini almadan güvenilir şekilde öğrenmenin bir yolu, ya da hiç ihtiyaç duymayan bir tasarım.
4. PR sırası doğru mu? Eksik bir adım, yanlış bir varsayım ya da gözden kaçan bir risk görüyor musun (Windows/macOS farkları, güvenlik, kullanıcı deneyimi)?
5. Kullanıcı açısından: ayar ve uyarılar anlaşılır mı? Kullanıcı bir şeye şaşırır mı?
6. İlk sürüme başlamadan ya da onu "destekleniyor" diye sunmadan önce hangi varsayımlar doğrulanmalı, hangi somut kabul ölçütleri sağlanmalı?

Her soru için kısa cevap ver. Bulgularını "must fix" (planı değiştirmeden ilerlemek zarar verir), "should fix" ve "nit" olarak ayır. Emin olmadığın yerde bunu söyle.
