    // 成片档（#出片 / 电影感）：只补用户没说的段，说了的不重复
    cases.push({
      name: 'cinematicPlan：普通请求不触发',
      pass: cinematicPlan('画一位银发少女在窗边看书', {})?.on === false,
    })
    const cpl = cinematicPlan('出片：一位穿白裙的少女坐在窗边，逆光', {})
    cases.push({
      name: 'cinematicPlan：说「出片」触发，且不重复用户已说的光/构图',
      pass:
        cpl.on === true &&
        cpl.steps === 30 &&
        cpl.cfg === 3.5 &&
        cpl.scheduler === 'sgm_uniform' &&
        cpl.extra.some((x) => x.includes('85mm')) &&
        !cpl.extra.some((x) => x.includes('柔和侧逆光')),
      got: JSON.stringify(cpl.extra),
    })
    cases.push({
      name: 'cinematicPlan：负向带反塑料词（只有精档 cfg3.5 才吃）',
      pass: cpl.negative.includes('塑料皮肤') && cpl.negative.includes('蜡像质感'),
    })
    cases.push({
      name: 'cinematicPlan：draw.cinematic.enabled=false 可整体关掉',
      pass: cinematicPlan('出片 一位少女', { cinematic: { enabled: false } }).on === false,
    })
    const rg = k2RefineGraph({}, { imageName: 'in.png', prompt: 'p', seed: 7 })
    const ks = rg['8'].inputs
    cases.push({
      name: 'k2RefineGraph：第 5 步起采、8 步、不加噪（只修细节不改构图）',
      pass: ks.start_at_step === 5 && ks.steps === 8 && ks.add_noise === 'disable' && ks.cfg === 1,
      got: JSON.stringify(ks),
    })
    cases.push({
      name: 'k2RefineGraph：输入图走 LoadImage，VAE 与 Lora 都是 K2 系',
      pass:
        rg['6'].inputs.image === 'in.png' &&
        /qwen_image_vae/.test(rg['3'].inputs.vae_name) &&
        /RealisticSnapshotKrea2V2/.test(rg['20'].inputs.lora_name),
    })
