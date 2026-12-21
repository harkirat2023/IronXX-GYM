(function(){
  const root=document.createElement('div');
  root.id='chatWidget';
  root.innerHTML=`
    <button id="chatToggle" title="Chat with us">💬</button>
    <div id="chatPanel">
      <div id="chatHeader">IRONX Assistant <button id="chatClose">✕</button></div>
      <div id="chatMessages"></div>
      <button id="chatHandover">Talk to human / Insan se baat karein</button>
      <div id="chatInputRow">
        <input id="chatInput" placeholder="Type your question...">
        <button id="chatSend">Send</button>
      </div>
    </div>`;
  document.body.appendChild(root);

  const panel=document.getElementById('chatPanel');
  const msgs=document.getElementById('chatMessages');
  const input=document.getElementById('chatInput');
  let convId=null;
  let busy=false;

  function addMsg(text,who){
    const d=document.createElement('div');
    d.className='chat-msg '+who;
    d.textContent=text;
    msgs.appendChild(d);
    msgs.scrollTop=msgs.scrollHeight;
  }

  document.getElementById('chatToggle').onclick=()=>{ panel.classList.toggle('open'); if(panel.classList.contains('open') && msgs.children.length===0){ addMsg('Namaste! IRONX FITNESS CLUB mein aapka swagat hai. Kaise help kar sakta hoon? (Timings, plans, fees, location, offers)','bot'); } };
  document.getElementById('chatClose').onclick=()=>panel.classList.remove('open');

  async function send(){
    const text=input.value.trim();
    if(!text||busy) return;
    busy=true; input.value='';
    addMsg(text,'user');
    try{
      const res=await fetch('/.netlify/functions/ai-chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:text,conversationId:convId})});
      const data=await res.json();
      if(!res.ok) throw new Error(data.error||'Error');
      convId=data.conversationId||convId;
      addMsg(data.reply,'bot');
    }catch(e){ addMsg('Sorry, something went wrong. Call us at 9779767776.','bot'); }
    busy=false;
  }
  document.getElementById('chatSend').onclick=send;
  input.addEventListener('keydown',e=>{if(e.key==='Enter')send();});

  document.getElementById('chatHandover').onclick=async()=>{
    if(busy) return; busy=true;
    try{
      const res=await fetch('/.netlify/functions/ai-chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:'human handover requested',conversationId:convId,handover:true})});
      const data=await res.json();
      addMsg(data.reply||'Our team will contact you shortly.','bot');
    }catch(e){ addMsg('Please call 9779767776.','bot'); }
    busy=false;
  };
})();