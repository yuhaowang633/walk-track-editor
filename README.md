# 步行轨迹工坊 · Walk Track Studio

在浏览器里画一条路线，一键生成**像真人走出来的 GPX 轨迹**：速度自然波动、横向游走、相关 GPS 噪声、平滑海拔、停留打卡点、步频/步幅元数据——全部在本地浏览器完成，纯静态网页，无需后端、无需安装。

在线使用：<https://yuhaowang633.github.io/walk-track-editor/>

> 由 [route-track-editor](https://github.com/yuhaowang633/route-track-editor) 演进而来，新增浏览器端步行 GPX 生成器，可直接导出标准 GPX 1.1。

## 功能

- **地图画路线**：高德标准 / 卫星 / 卫星+标注三种底图，任意点选路径点（操场、广场、园区内部都行），绿点可拖动微调；
- **地址搜索**：输入中文地点名搜索并定位添加（Photon，OSM 数据，免 key）；
- **平滑 / 吸附**：Chaikin 平滑 + 5 m 等距重采样，或调用 OSRM 公共路网服务吸附到真实道路；
- **停留点**：每个路径点可单独设置停留秒数（如打卡点停 15 秒），生成轨迹会在对应位置原地停留；
- **真实步行模型**（`walkgen.js`，纯 JS 无依赖）：
  - 速度：均值回归的 Ornstein–Uhlenbeck 过程，默认 1.35 m/s（约 4.9 km/h）；
  - 路径：横向游走（OU 过程），不会贴成一条完美折线；
  - 定位噪声：AR(1) 相关噪声 + 白噪声（默认 σ = 1.5 m），更接近手机真实 GPS 输出；
  - 海拔：多频正弦起伏 + 微小抖动；
  - 元数据：速度、航向、accuracy，以及步频（`clamp(1.55 + 0.65 × (v − 0.9), 1.4, 2.4)` Hz，约 1.87 Hz @ 1.35 m/s，步幅约 0.73 m）；
- **一键导出**：
  - `下载 .gpx`：标准 GPX 1.1（WGS-84，1 Hz），带 `hunter:speed/course/accuracy` 扩展（可关闭）；
  - `下载 meta.json`：路程、时长、均速、步频、步数、种子、起止时间；
  - 路线 JSON（`[[lon,lat]]` 或 `[[lon,lat,stop_s]]`）复制 / 下载 / 导入，方便二次编辑或交给其他工具；
- **可复现**：固定随机种子 + 出发时间即可生成完全相同的轨迹；留空则随机，生成后会回填种子；
- **坐标换算**：地图瓦片用 GCJ-02，所有导出统一为 WGS-84；GCJ-02 → WGS-84 使用迭代反算，往返误差 < 1 cm。

## 快速开始

### 直接打开

下载本仓库，双击 `index.html` 即可（或 `python3 -m http.server` 后访问 `http://localhost:8000`）。

### 使用步骤

1. 搜索或缩放到目标区域，在地图上依次点路径点；
2. 点 **生成平滑轨迹**（或 **吸附道路**），红色/蓝色线为规划路线；
3. 在「路径点与停留」里给需要停留的点填秒数（可选）；
4. 调整平均速度、GPS 噪声、出发时间、随机种子等参数；
5. 点 **生成步行 GPX**，地图上橙色虚线即带噪声的实际轨迹，再点 **下载 .gpx**。

> 需要联网：Leaflet 来自 jsDelivr CDN，地图瓦片来自高德，搜索走 Photon，吸附道路走 OSRM 公共服务（有速率限制，批量使用请自建）。路线坐标只在你的浏览器里计算，不会上传到任何服务器。

### 导出的 GPX 示例

```xml
<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="walk-track-editor"
     xmlns="http://www.topografix.com/GPX/1/1"
     xmlns:hunter="urn:hunter-lbs:gpx:1">
  <metadata><name>campus-walk</name><time>2026-12-17T06:05:00.000Z</time></metadata>
  <trk>
    <name>campus-walk</name>
    <type>walking</type>
    <trkseg>
      <trkpt lat="31.2304000" lon="121.4749640">
        <ele>51.23</ele>
        <time>2026-12-17T06:05:00.000Z</time>
        <extensions>
          <hunter:speed>1.34</hunter:speed>
          <hunter:course>181.2</hunter:course>
          <hunter:accuracy>2.6</hunter:accuracy>
        </extensions>
      </trkpt>
      ...
```

## 文件说明

| 文件 | 说明 |
|---|---|
| `index.html` | 网页界面：地图编辑 + 参数面板 + 导出 |
| `walkgen.js` | 步行轨迹生成核心（浏览器 / CommonJS 通用，无依赖） |
| `sample_route.json` | 示例路线：上海人民广场附近半径约 120 m 的圆形（37 点，WGS-84） |
| `LICENSE` | MIT |

## 参数说明

| 参数 | 默认 | 说明 |
|---|---|---|
| 平均速度 | 1.35 m/s | 步行均速，约 4.9 km/h |
| GPS 噪声 σ | 1.5 m | 定位抖动幅度；默认下 1 Hz 轨迹的 p95 瞬时速度约 2.5 m/s、加速度约 0.56 m/s² |
| 出发时间 | 当前本地时间 | 转换为 UTC 写入 GPX |
| 随机种子 | 随机 | 固定后结果可复现 |
| 速度波动 | 0.16 | OU 速度过程噪声（m/s/√s） |
| 横向游走 σ | 0.35 m | 相对规划路线的左右摆动 |
| 最低 / 最高速度 | 0.45 / 2.2 m/s | 瞬时速度截断 |
| 采样率 | 1 Hz | 每秒点数 |
| 基准海拔 / 起伏 | 50 / 3 m | 海拔 = 基准 + 三频正弦 + 0.15 m 抖动 |
| 扩展 | 开 | 输出 `hunter:speed/course/accuracy` |

## 浏览器端 API（walkgen.js）

如果要在自己的项目里直接调用：

```js
// path: [[lon, lat], ...] (WGS-84)，停靠点可额外传 stop_s
const result = WalkGen.generate({
  path: [[121.474964, 31.2304], [121.472436, 31.2304]],
  stops: [{ s: 0, stop_s: 0 }, { s: 340, stop_s: 15 }],
  name: 'demo',
  speed: 1.35,
  noise: 1.5,
  seed: 42,
  startTime: new Date('2026-12-17T06:05:00Z')
});
// result.gpx  -> GPX 1.1 字符串
// result.meta -> 元数据对象
// result.points -> [{ lat, lon, ele, timeMs, speed, course, accuracy, s }, ...]
```

也可以只调用 `WalkGen.simulate(options)` 拿原始点列，或 `WalkGen.buildGpx(points, meta, { name, extensions })` 自行序列化。

## 兼容性与已知限制

- Chrome / Edge / Firefox 现代浏览器；移动端面板会自动落到底部；
- 高德瓦片原生最高 18 级，更高缩放级别用 `maxNativeZoom` 拉伸显示；
- OSRM 公共服务（`router.project-osrm.org`）在中国大陆访问不稳定，且公网服务的 `/foot/` 实际走的是驾车配置，规划步行路线时建议用 **生成平滑轨迹** 手动拉点；
- 地址搜索和路网吸附依赖第三方公共服务，服务不可用时仍可正常点选和生成 GPX；
- 编辑器的地图底图是 GCJ-02，导入/导出的 JSON 和 GPX 一律是 WGS-84。

## 验证结果

使用独立的 17 项离线校验器检查浏览器生成的 GPX（37 点环形路线、约 753 m、含 15 秒停留点、种子 7）：

- 17/17 PASS：时间单调、采样间隔 1.00 s、瞬移 0 段、p95 瞬时速度 2.50 m/s、p95 加速度 0.56 m/s²、噪声残差 p95 1.34 m、步幅 0.73 m/步、步频 1.83 Hz、停留段正确检出。

## 声明

本项目用于应用开发测试、运动轨迹规划与定位功能验证等正当用途。使用时请遵守目标平台条款及所在地法律法规，不要用于伪造考勤、骗取奖励或其他误导性用途。

## License

MIT © 2026 yuhaowang633
