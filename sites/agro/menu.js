// Fecha o menu do celular quando a pessoa escolhe um item. Sem isto o site continua funcionando.
document.querySelectorAll('header details a').forEach(a => a.addEventListener('click', () => a.closest('details').removeAttribute('open')))
