# Yerel DEHA geliştirme kurulumu

Otomatik keşif kotası ve yalnız okuma sayısıyla görevi durdurma kaldırıldı.
`DEHA_IMPLEMENTATION_GUARD` ve `DEHA_DISCOVERY_CALLS` eski .env dosyalarında kalsa
bile bir sınırı yeniden etkinleştirmez. Eski sohbetlerdeki implementation sayaçları
yalnız tarihsel veri olarak korunur. `/guard` eski komutla uyumluluk için sadece
bu kaldırılma bilgisini gösterir; sıfırlanacak sayaç yoktur. `/smart` görev niyeti
sınıflandırması sürer, ancak bu sınıflandırma araç erişimini kısıtlamaz.

Sohbet kayıtları artık aynı klasörde tarihli `conversation.md`, `task.md`, `secondbrain.md`
ve `records.json` olarak tutulur. Görevler sabit kimlik, durum, oluşturulma/güncelleme zamanı,
tamamlanma kanıtı ve iptal gerekçesi taşır. Zamanlar UTC'dir; eski kayıttan taşınan ve asıl
zamanı bilinmeyen mesajlar açıkça aktarım olarak etiketlenir. `brain.md` uyumluluk için kalır.
`/task` ve `/memory` yerel dosyaları API çağrısı yapmadan gösterir. JSON kayıtları asıldır;
Markdown dosyaları otomatik görünüm olduğundan güncellemeler `conversation_memory`, `brain`
ve build içindeki `task_plan` araçlarıyla yapılmalıdır.

`node scripts/conversation-records-smoke.cjs`, A sohbetinde plan oluşturma, B'de bu plana
erişimin reddi, çalışan isteğin kullanıcı gerekçesiyle durdurulması ve A'nın ayrı süreçte
kendi planıyla devam etmesini yerel model sunucusunda test eder. `isolation-smoke.cjs`
paralel süreçlerin planlarını da ayırır. Hiçbiri ücretli model çağrısı yapmaz.

`node scripts/build-redis-smoke.cjs`, canlı bağlantı tutan yerel bir Redis protokol
sunucusuyla terminal `deha build` komutunun başarıda 0, hatada 1 ile çıktığını ve
çıkmadan görev kaydını yazıp Redis bağlantısını kapattığını doğrular. İlk bağlantı
henüz kurulurken gelen kaydetme/kapanış çağrıları aynı bağlantı sözünü bekler.

Onay menüleri ve `/model` / `/config` sihirbazları terminal girişini tek sahipli
olarak alır. Menü kapanınca asıl stdin, raw mode ve sohbet pipe'ı geri yüklenir;
yalnız readline.resume() kullanmak Linux'ta sonraki mesajı kilitliyordu. Menü
cevapları sohbet kuyruğuna düşmez. Bekleyen mesaj önce diske kaydedilir, ardından
"Sıraya eklendi" bildirimi gösterilir. Otomatik izin / zaman aşımı seçimi değişmez.

Linux'ta gerçek TTY regresyonu: `python3 scripts/interactive-tty-smoke.py`.
Otomatik izin yolu: `python3 scripts/interactive-tty-smoke.py dist/index.js timeout`.
Test ayrı bir PTY, geçici ev dizini ve yerel sahte model kullanır; gerçek OAuth
kodlarını veya API hesaplarını kullanmaz. Windows'taki pipe testleri bu terminal
modu hatasını yakalayamadığından VPS dağıtımında bu kontrol ayrıca çalıştırılır.

xAI araç çağrıları ve `tool_choice` tekrar denemesi artık normal Chat ile aynı, sohbet başına
kalıcı `x-grok-conv-id` kullanır. Yeni sohbet başka kimlik alır; resume kimliği korur.
Gözetimsiz çalıştırma için mevcut otomatik onay/zaman aşımı davranışı değiştirilmedi.
Bu değişiklik öncesi sürüm: `backup/pre-conversation-ledger-20261209` (8464a03).

Her sohbetin brain, tampon ve özeti ilgili proje içinde ayrı saklanır:
`.deha/sessions/<sohbet-id>/brain.md`, `session-buffer.json` ve `summary.md`.
Aynı projede açılan iki agent da farklı sohbet kimlikleri ve farklı dosyalar kullanır.
Başlangıçta brain dosyasının tam yolu gösterilir. Proje yolu sohbet sırasında değişirse
sonraki kayıtlar o proje içindeki aynı sohbet klasörüne yazılır.

Düz `deha`, `/new` ve `/clear` temiz sohbet başlatır. `deha resume <id>` sohbetin
kendi proje dizinini ve hafızasını geri yükler. Aktif sohbeti başka bir süreçte tekrar
açmak veya aynı `DEHA_SESSION_SCOPE` ile eşzamanlı yazmak engellenir.
Redis/vektör hafızası da sohbet ve projeye göre ayrılır; global eski brain/özet
dosyaları yeni sohbetlere otomatik aktarılmaz. Eski kayıtlar silinmez; eski JSON'da
workspace eksikse, açıkça devam ettirilen eski oturum için eski brain dosyası kurtarılabilir.
Önceden birbirine karışmış bir kaydın içeriği otomatik ayrıştırılmaz.

`/oldconversations` ve araması aktif projeyle sınırlıdır. Diğer projelerin ve proje
etiketi olmayan eski sohbetlerin listesi açıkça `/oldconversations all` ile görülebilir.
Sohbet ID'leri UUID içerir; aynı saniyede başlatılan agentlar aynı kayda yazmaz.

`npm run build` ardından `node scripts/isolation-smoke.cjs`, gerçek paralel süreçlerle
brain/tampon ayrımını, proje değişimini, aktif sohbete ikinci erişimin reddini ve
zorla kapatılan sohbetin kendi projesinde kurtarılmasını test eder.

Geliştirme klasörü: `C:\Users\Administrator\DEHA-CLI`.
Global `deha` komutu `npm link` ile bu klasöre bağlıdır.
Kaynak değiştirdikten sonra `npm run build` çalıştırın ve açık DEHA oturumunu yeniden başlatın.

```powershell
cd C:\Users\Administrator\DEHA-CLI
npm run build
npx vitest run --maxWorkers=2
npm run test:local
deha doctor
deha
```

`test:local`, ücretli API çağrısı yapmadan gerçek CLI süreçlerini yerel bir test sağlayıcısıyla çalıştırır. Dosya okuma/yazma, shell, brain, süreç kapatma ve resume, boşluklu yolda Python venv, HTTP testi ve Chromium ekran görüntüsünü kontrol eder. Test dosyalarının konumunu sonunda yazdırır. Python ve Playwright Chromium kurulu olmalıdır.

Gerçek OpenRouter bağlantısı ve dosya okuma/yazma agent akışı ayrıca denenmiştir. API anahtarları `.env` içindedir ve Git'e eklenmez.

Redis/ChromaDB isteğe bağlıdır; yerel dosya belleği bunlar olmadan çalışır. Açılış eksik servisleri varsayılan olarak kurmaz. Otomatik servis başlangıcını kapatmak için `DEHA_AUTO_START_SERVICES=0`; eksik servislerin kurulumuna izin vermek için `DEHA_AUTO_INSTALL_SERVICES=1` kullanılabilir.

Sohbeti korumak için normal şekilde çıkıp `deha resume <id>` kullanın. `/clear` ve `/new` bilerek yeni sohbet başlatır. JSON checkpointleri brain, aktif görev ve araç günlüğünü taşır; Markdown dosyaları okunabilir geçmişi sağlar.

Çalışma sırasında her mesaj ve workspace güncellemesi, proje tamponuna ek olarak `~/.deha/conversations/<id>.session.json` dosyasına yazılır. Agent turu tamamlanmasa bile `/oldconversations` bu kaydı listeler; `resume` tam araç çağrılarını ve brain bilgisini yükler. Yerel tampon ve yedeği okunamazsa aynı proje dizinine ait en son global checkpoint denenir. Global checkpointin de `.bak` yedeği vardır. Bu kayıtlar makinenin diskindedir; Colab çalışma zamanı sıfırlanmasına karşı ayrıca Drive yedeği gerekir.

`npm run build` ardından `node scripts/recovery-smoke.cjs`, izole geçici dizinde gerçek süreci zorla kapatıp yeniden açar; görev/brain/araç kayıtlarını ve bozuk yerel tampondan kurtarmayı doğrular.

DEHA çalışırken yeni mesajı yazıp Enter'a basabilirsiniz. Mesajlar mevcut turu değiştirmeden sıraya alınır ve tur tamamlandıktan sonra tek tek işlenir. `/queue` bekleyenleri gösterir; `/queue remove 2` ikinci bekleyeni kaldırır; `/queue clear` bekleyenleri temizler. ESC mevcut agent turunu iptal eder; bekleyen mesajların işlenmesi devam eder. Diğer komutlar da sırayla çalışır. Bekleyen metinler çalıştırılana kadar model geçmişine eklenmez ve checkpointlerde saklanır; yeniden açılışta sırayla işlenir.

`node scripts/queue-smoke.cjs`, ücretli API kullanmadan gerçek CLI'de iş sürerken mesaj gönderme, sıra yönetimi, UTF-8 çok satırlı yapıştırma ve araç sonuçları sonrasında mesaj sırasını doğrular.
