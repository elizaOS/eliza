package ai.eliza.plugins.securestore.nativeonly;

import android.util.AtomicFile;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.*;
import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import org.junit.Test;
import static org.junit.Assert.*;

/** Synthetic JSON only. Real Android Keystore and the deployed two-byte header. */
public final class JsonCredentialSlotsInstrumentedTest {
 private static final class Fixture implements AutoCloseable {
  final File root=new File(InstrumentationRegistry.getInstrumentation().getTargetContext().getNoBackupFilesDir(),"json-slots-"+UUID.randomUUID());
  final String alias="eliza.json-slots-test."+UUID.randomUUID();
  final KeyStore keys=KeyStore.getInstance("AndroidKeyStore");
  Fixture()throws Exception{assertTrue(root.mkdirs());keys.load(null);}
  JsonCredentialSlots store(){return new JsonCredentialSlots(root,alias,slot->1024);}
  @Override public void close()throws Exception{for(File file:root.listFiles())assertTrue(file.delete());assertTrue(root.delete());keys.deleteEntry(alias);}
 }
 @Test public void deployedFrameBackupAndAuthenticatedSlotArePreserved()throws Exception{
  try(Fixture f=new Fixture()){
   JsonCredentialSlots store=f.store();String slot="example:v1:device",value=" {\"fixture\":\"synthetic 🔑\"}\n";
   assertNull(store.read(slot));store.write(slot,value);assertEquals(value,f.store().read(slot));
   AtomicFile file=store.slotFile(store.slotHash(slot));byte[] bytes=Files.readAllBytes(file.getBaseFile().toPath());
   assertEquals(1,bytes[0]);assertEquals(12,bytes[1]);assertFalse(new String(bytes,StandardCharsets.UTF_8).contains("synthetic"));
   SecretKey key=(SecretKey)f.keys.getKey(f.alias,null);assertNull(key.getEncoded());
   // Produce an independent old-writer frame: version, IV length, IV, ciphertext/tag.
   Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.ENCRYPT_MODE,key);cipher.updateAAD(store.slotHash(slot).getBytes(StandardCharsets.US_ASCII));
   byte[] ciphertext=cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
   try(FileOutputStream out=new FileOutputStream(file.getBaseFile())){out.write(1);out.write(cipher.getIV().length);out.write(cipher.getIV());out.write(ciphertext);}
   byte[] old=Files.readAllBytes(file.getBaseFile().toPath());assertEquals(value,f.store().read(slot));assertArrayEquals(old,Files.readAllBytes(file.getBaseFile().toPath()));
   File backup=new File(file.getBaseFile()+".bak");Files.move(file.getBaseFile().toPath(),backup.toPath());assertEquals(value,f.store().read(slot));assertFalse(backup.exists());
   File wrong=store.slotFile(store.slotHash("different-slot")).getBaseFile();Files.copy(file.getBaseFile().toPath(),wrong.toPath());
   try{store.read("different-slot");fail("Wrong slot AAD accepted");}catch(javax.crypto.AEADBadTagException expected){}
   bytes=Files.readAllBytes(file.getBaseFile().toPath());bytes[bytes.length-1]^=1;Files.write(file.getBaseFile().toPath(),bytes);
   try{store.read(slot);fail("Tampered ciphertext accepted");}catch(javax.crypto.AEADBadTagException expected){}
   store.remove(slot);assertNull(store.read(slot));store.remove("different-slot");
  }
 }
 @Test public void independentInstancesSerializeColdKeysAndCompareExchange()throws Exception{
  try(Fixture f=new Fixture()){
   ExecutorService pool=Executors.newFixedThreadPool(8);
   try{
    CountDownLatch start=new CountDownLatch(1);List<Future<Boolean>> contenders=new ArrayList<>();
    for(int i=0;i<8;i++){final int index=i;contenders.add(pool.submit(()->{start.await();JsonCredentialSlots store=f.store();store.write("own:"+index,"{\"index\":"+index+"}");return store.compareExchange("winner",null,"{\"index\":"+index+"}");}));}
    start.countDown();int winners=0;for(Future<Boolean> result:contenders)if(result.get(30,TimeUnit.SECONDS))winners++;assertEquals(1,winners);
    for(int i=0;i<8;i++)assertEquals("{\"index\":"+i+"}",f.store().read("own:"+i));
    JsonCredentialSlots store=f.store();String previous=store.read("winner");assertFalse(store.compareExchange("winner","{}",null));assertEquals(previous,store.read("winner"));
    assertTrue(store.compareExchange("winner",previous,"null"));assertEquals("null",store.read("winner"));assertTrue(store.compareExchange("winner","null",null));assertNull(store.read("winner"));
   }finally{pool.shutdownNow();assertTrue(pool.awaitTermination(30,TimeUnit.SECONDS));}
  }
 }
 @Test public void hostLimitsCountUtf8BytesAndRejectedWritesPreserveCommittedData()throws Exception{
  try(Fixture f=new Fixture()){
   JsonCredentialSlots store=f.store();store.write("bounded","{}");
   for(String rejected:new String[]{"", "{} trailing", "\""+new String(new char[400]).replace('\0','界')+"\""}){
    try{store.write("bounded",rejected);fail("Invalid JSON/size accepted");}catch(Exception expected){}
    assertEquals("{}",store.read("bounded"));
   }
   String maximum="\""+new String(new char[1022]).replace('\0','a')+"\"";store.write("bounded",maximum);assertEquals(maximum,store.read("bounded"));
   JsonCredentialSlots alternate=new JsonCredentialSlots(f.root,f.alias,slot->slot.equals("larger")?2048:1024);
   String larger="\""+new String(new char[1500]).replace('\0','b')+"\"";alternate.write("larger",larger);assertEquals(larger,alternate.read("larger"));
   try{store.read("larger");fail("Read limit ignored");}catch(IllegalArgumentException expected){}
   // Ciphertext framing allowance must not increase the plaintext byte limit.
   for(int bytes:new int[]{1025,1058}){
    String nearLimit="\""+new String(new char[bytes-2]).replace('\0','c')+"\"";
    alternate.write("larger",nearLimit);assertEquals(nearLimit,alternate.read("larger"));
    try{store.read("larger");fail("Near-boundary read limit ignored");}catch(IllegalArgumentException expected){}
    assertEquals(nearLimit,alternate.read("larger"));
   }
   try{store.slotFile("../escape");fail("Unsafe filename accepted");}catch(IllegalArgumentException expected){}
  }
 }
 @Test public void loweredLimitKeepsOlderDataReadableAndAcceptsOnlyShrinkingWrites()throws Exception{
  try(Fixture f=new Fixture()){
   // A host lowers a slot from 2048 to 1024 bytes while a 1502-byte document is stored.
   JsonCredentialSlots before=new JsonCredentialSlots(f.root,f.alias,slot->2048);
   String stored="\""+new String(new char[1500]).replace('\0','d')+"\"";before.write("lowered",stored);
   JsonCredentialSlots after=new JsonCredentialSlots(f.root,f.alias,slot->1024,slot->2048);
   assertEquals(stored,after.read("lowered"));
   String grown="\""+new String(new char[1501]).replace('\0','e')+"\"";
   try{after.write("lowered",grown);fail("Growth above the lowered limit accepted");}catch(JsonCredentialSlots.CapacityException expected){}
   assertEquals(stored,after.read("lowered"));
   String shrunk="\""+new String(new char[1200]).replace('\0','f')+"\"";after.write("lowered",shrunk);assertEquals(shrunk,after.read("lowered"));
   try{after.write("lowered",stored);fail("Regrowth above the lowered limit accepted");}catch(JsonCredentialSlots.CapacityException expected){}
   assertEquals(shrunk,after.read("lowered"));
   assertTrue(after.compareExchange("lowered",shrunk,"{}"));
   try{after.write("lowered",shrunk);fail("A slot below the lowered limit grew above it");}catch(JsonCredentialSlots.CapacityException expected){}
   try{after.write("empty",shrunk);fail("A missing slot was created above the lowered limit");}catch(JsonCredentialSlots.CapacityException expected){}
   assertNull(after.read("empty"));
   try{new JsonCredentialSlots(f.root,f.alias,slot->1024,slot->512).read("lowered");fail("Retained limit below the limit accepted");}catch(IllegalArgumentException expected){}
   assertEquals("{}",after.read("lowered"));
  }
 }
 @Test public void unpairedSurrogatesInNamesAndValuesAreRefusedInsteadOfCollidingOrMangling()throws Exception{
  try(Fixture f=new Fixture()){
   JsonCredentialSlots store=f.store();store.write("a?","{}");
   for(String name:new String[]{"a\uD800","a\uDC00","\uD800a","a\uD83D\uDE42\uD800"}){
    try{store.write(name,"{\"other\":true}");fail("Unpaired-surrogate slot name written: "+name.length());}catch(IllegalArgumentException expected){}
    try{store.read(name);fail("Unpaired-surrogate slot name read");}catch(IllegalArgumentException expected){}
    try{store.remove(name);fail("Unpaired-surrogate slot name removed");}catch(IllegalArgumentException expected){}
   }
   assertEquals("{}",store.read("a?"));
   for(String value:new String[]{"\"\uD800\"","\"x\uDC00\""}){
    try{store.write("a?",value);fail("Unpaired-surrogate value written");}catch(IllegalArgumentException expected){}
    assertEquals("{}",store.read("a?"));
   }
   String paired="\"\uD83D\uDE42\"";store.write("a?",paired);assertEquals(paired,store.read("a?"));
   SecureSlots slots=new SecureSlots(f.root,f.alias,SecureSlotPolicy.DEFAULT);
   assertEquals(SecureSlotPolicy.ExchangeOutcome.Refused,slots.write(SecureSlotPolicy.Caller.RendererCaller,"a\uD800","{}"));
   assertTrue(slots.read(SecureSlotPolicy.Caller.RendererCaller,"a\uD800") instanceof SecureSlots.Refused);
   assertEquals(SecureSlotPolicy.ExchangeOutcome.Refused,slots.remove(SecureSlotPolicy.Caller.RendererCaller,"a\uD800"));
   assertEquals(paired,store.read("a?"));
   assertEquals(SecureSlotPolicy.ExchangeOutcome.Refused,slots.write(SecureSlotPolicy.Caller.RendererCaller,"fresh","\"\uD800\""));
   assertTrue(slots.read(SecureSlotPolicy.Caller.RendererCaller,"fresh") instanceof SecureSlots.Absent);
   assertEquals(SecureSlotPolicy.ExchangeOutcome.Refused,slots.compareAndExchange(SecureSlotPolicy.Caller.NativeCaller,"fresh",null,"\"\uD800\""));
   assertTrue(slots.read(SecureSlotPolicy.Caller.RendererCaller,"fresh") instanceof SecureSlots.Absent);
  }
 }
}
