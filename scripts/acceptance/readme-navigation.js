(async () => {
  const body = document.querySelector('#detail-readme');
  const status = document.querySelector('#detail-readme-status');
  const link = label => Array.from(body.querySelectorAll('a')).find(a => a.textContent.trim() === label);
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const atSecondHeading = () => {
    const heading = body.querySelector('#readme-h-安装-1');
    return heading && Math.abs(heading.getBoundingClientRect().top - body.getBoundingClientRect().top - 8) < 2;
  };
  check(link('第二次安装'), 'Open the isolated fixture example document first');
  check(body.querySelectorAll('#readme-h-安装').length === 1, 'Duplicate first heading ID');
  link('第二次安装').click();
  check(atSecondHeading(), 'Second heading not reached');
  await link('指南').onclick(new MouseEvent('click'));
  check(link('说明'), 'Guide not opened');
  await document.querySelector('#detail-readme-back').onclick();
  check(atSecondHeading(), 'Back lost the second heading');

  for (const action of ['跳转安装', '顶部']) {
    const pending = link('打开指南').onclick(new MouseEvent('click'));
    check(body.getAttribute('aria-busy') === 'true', 'Guide request not started');
    if (action === '顶部') document.querySelector('#detail-readme-top').click();
    else link(action).click();
    check(!body.hasAttribute('aria-busy') && status.hidden, action + ' left a loading notice');
    const scroll = body.scrollTop;
    check(action === '顶部' ? scroll === 0 : scroll > 0 && !atSecondHeading(), action + ' missed destination');
    await pending;
    check(link('第二次安装') && body.scrollTop === scroll && status.hidden, action + ' was overwritten');
  }
  return 'README navigation passed';
})()
