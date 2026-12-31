# Бух, баавгайн 3D загвар

`public/3d/bull.glb`, `public/3d/bear.glb` хоёрыг эндээс гаргана. Гаднын
загвар ашиглаагүй: `scripts/silhouettes` дахь хоёр зургийн хүрээг
(`outlines.json`) эзлэхүүнтэй болгож, булчин, үс, эвэр, сарвуу, яс нэмсэн.

```sh
pip install numpy scipy scikit-image fast-simplification
npm i --no-save @gltf-transform/core @gltf-transform/functions @gltf-transform/extensions meshoptimizer

cd scripts/sculpt
python3 animals.py 7600     # bull.json, bear.json (хэдэн минут)
node glb.mjs                # bull.glb, bear.glb
```

- `shape.py` — зургийн хүрээнээс гадаргуу үүсгэх, цэг бүрийг ясанд холбох хэсэг.
- `animals.py` — хоёр амьтны хэсэг бүрийн байрлал. Нэгж нь зургийн өөрийнх нь
  нэгж: өргөн нь 100, `y` нь дээрээс доош.
- `glb.mjs` — glTF файл болгож шахах, материалын өнгө.

Хөдөлгөөн нь файлд биш, `components/bullBear/arena.ts`-д байгаа.
Загвараа өөрчилбөл файлын нэрийг нь солино: хөтөч нь долоо хоног хадгалдаг.
