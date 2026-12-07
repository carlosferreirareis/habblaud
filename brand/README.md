# Marca própria / Your own brand

Troque o nome (e os ícones) que o Habblaud mostra: título da aba, notificações, logotipo do topo e app instalado no celular.

```powershell
npm run brand:apply -- "Minha Empresa"                       # só o nome
npm run brand:apply -- infinita-digital                      # um pacote desta pasta (brand.json + PNGs)
npm run brand:apply -- "Minha Empresa" --icons C:\meus-icones  # nome + seus ícones
npm run brand:reset                                          # volta ao Habblaud
npm run build                                                # depois de qualquer um, e reinicie o servidor
```

Para criar um pacote seu: uma pasta aqui com `brand.json` (`{ "name": "Minha Empresa" }`) e PNGs com os mesmos nomes de `client/public/assets/brand/` (`icon-192.png`, `icon-512.png`, `favicon-32.png`, `logo-mark.png`...). Só os arquivos presentes são trocados.

`infinita-digital` é o pacote da Infinita Digital, incluído como exemplo.
