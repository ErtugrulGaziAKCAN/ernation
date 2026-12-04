# Yedek el kitabı

Bu dosya yedek, geri yükleme ve geri sarma adımlarının el kitabıdır. Yedek deposunun adı her yerde `<yedek-deposu>` olarak yazılır; gerçek adı bu depoda geçmez.

## Elle silinmiş bir geceyi unutmak (`forget-night`)

Her gece, budamadan önce, saklanan gecelerin listede eksiksiz durduğunu denetler. Bir önceki gecenin kaydındaki (`store_nights`) ve hâlâ saklanması gereken bir gece listede yoksa hiçbir şey silinmez ve gece yedeği `prune_listing_incomplete` uyarısıyla biter. Liste geçici olarak eksik geldiyse ertesi gece kendiliğinden düzelir.

Bir gece GitHub arayüzünden elle silindiyse uyarı, o gece saklama süresinden çıkana kadar (en çok 6 ay) her gece tekrarlanır ve bu sürede budama yapılmaz. Bunu durdurmak için o geceyi unutun:

```sh
GITHUB_TOKEN=$(gh auth token) npx tsx tools/backup/src/cli.ts forget-night --store github:<yedek-deposu> 2026-11-22
```

Tarih yerine gecenin tam adı da verilebilir (`gece-2026-11-22-2`).

Komutun yaptıkları:

- **Kayıt:** `unutulan` sürümüne `gece-…unutuldu` adında tek bir kayıt yazar. Gece bundan sonra beklenmez.
- **Silme yok:** komut kendisi hiçbir şeyi silmez. O gecenin tek başına tuttuğu parçaları sıradaki gecelerin olağan, adım adım budaması siler. Kaydın kendisi de, en yeni gecenin kaydı o geceyi artık anmadığında budamayla silinir.
- **Çıktı:** yaptığını tek satırla yazar: `unutuldu: gece-… (kayıt: unutulan/….unutuldu; hiçbir şey silinmedi)`.

Komutun reddettiği durumlar (çıkış kodu 1, hiçbir şey yazılmaz):

- **Gece hâlâ depoda:** `unutulamadı: gece-… hâlâ depoda`. Gece gerçekten silinmediyse unutulacak bir şey yoktur.
- **Gece hiçbir kayıtta yok:** `unutulamadı: gece-… hiçbir kayıtta yok`.
- **Daha sonraki saklanan bir gece o gecenin parçalarına dayanıyor:** `unutulamadı: gece-…; şu geceler onun parçalarına dayanıyor: …`. Bu durumda o geceler de geri yüklenemez durumdadır. İzleme (`izle`) eksik parçaları adlarıyla bildirir. Önce o gecelerin durumunu çözün; gerekirse onları da elle silip sırayla, en yeniden başlayarak unutun.
