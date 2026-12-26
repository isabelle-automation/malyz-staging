// MALYZ LM-293 — ponte do Web Payments SDK do Square (web).
// O SDK oficial tokeniza o cartão NO NAVEGADOR: o número do cartão
// nunca toca o nosso servidor nem o app — sai daqui só um nonce
// (source_id de uso único) que a Edge Function square-billing cobra.
// applicationId e locationId NÃO são segredos (docs oficiais).
// Sandbox e produção usam CDNs diferentes — o ambiente vem do app.
window.malyzSquareLoad = function (sandbox) {
  return new Promise(function (resolve, reject) {
    if (window.Square) { resolve(true); return; }
    var s = document.createElement('script');
    s.src = sandbox
      ? 'https://sandbox.web.squarecdn.com/v1/square.js'
      : 'https://web.squarecdn.com/v1/square.js';
    s.onload = function () { resolve(true); };
    s.onerror = function () { reject(new Error('square_sdk_load_failed')); };
    document.head.appendChild(s);
  });
};

// Retorna o nonce (token) ou lança Error com código legível.
window.malyzSquareTokenize = async function (applicationId, locationId, sandbox, containerId) {
  await window.malyzSquareLoad(sandbox);
  var payments = window.Square.payments(applicationId, locationId);
  var card = await payments.card();
  await card.attach('#' + containerId);
  var result = await card.tokenize();
  if (result.status !== 'OK') {
    var code = (result.errors && result.errors[0] && result.errors[0].code) || 'tokenize_failed';
    throw new Error(code);
  }
  return result.token;
};
