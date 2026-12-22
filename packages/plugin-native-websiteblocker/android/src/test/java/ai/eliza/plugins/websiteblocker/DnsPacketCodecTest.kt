package ai.eliza.plugins.websiteblocker

import java.net.Inet4Address
import java.net.InetAddress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DnsPacketCodecTest {
    private val dnsAddress = InetAddress.getByName("10.0.0.2") as Inet4Address

    private fun packet(
        flagsOffset: Int = 0x4000,
        dnsFlags: Int = 0x0100,
        questionCount: Int = 1,
        question: ByteArray = byteArrayOf(
            3, 'w'.code.toByte(), 'w'.code.toByte(), 'w'.code.toByte(),
            7, 'e'.code.toByte(), 'x'.code.toByte(), 'a'.code.toByte(),
            'm'.code.toByte(), 'p'.code.toByte(), 'l'.code.toByte(), 'e'.code.toByte(),
            3, 'c'.code.toByte(), 'o'.code.toByte(), 'm'.code.toByte(),
            0, 0, 1, 0, 1,
        ),
    ): ByteArray {
        val dns = ByteArray(12 + question.size)
        dns[0] = 0x12
        dns[1] = 0x34
        dns[2] = (dnsFlags ushr 8).toByte()
        dns[3] = dnsFlags.toByte()
        dns[4] = (questionCount ushr 8).toByte()
        dns[5] = questionCount.toByte()
        question.copyInto(dns, 12)
        val udpLength = 8 + dns.size
        val packet = ByteArray(20 + udpLength)
        packet[0] = 0x45
        packet[2] = ((20 + udpLength) ushr 8).toByte()
        packet[3] = (20 + udpLength).toByte()
        packet[6] = (flagsOffset ushr 8).toByte()
        packet[7] = flagsOffset.toByte()
        packet[8] = 64
        packet[9] = 17
        byteArrayOf(10, 0, 0, 1).copyInto(packet, 12)
        dnsAddress.address.copyInto(packet, 16)
        packet[20] = 0xC0.toByte()
        packet[21] = 0x00
        packet[23] = 53
        packet[24] = (udpLength ushr 8).toByte()
        packet[25] = udpLength.toByte()
        dns.copyInto(packet, 28)
        return packet
    }

    @Test
    fun parsesASingleQuestionQuery() {
        val query = DnsPacketCodec.parseUdpDnsQuery(packet(), packet().size, dnsAddress)
        assertEquals("www.example.com", query?.queryName)
    }

    @Test
    fun refusesIpv4Fragments() {
        val moreFragments = packet(flagsOffset = 0x2000)
        assertNull(DnsPacketCodec.parseUdpDnsQuery(moreFragments, moreFragments.size, dnsAddress))
        val laterFragment = packet(flagsOffset = 0x0001)
        assertNull(DnsPacketCodec.parseUdpDnsQuery(laterFragment, laterFragment.size, dnsAddress))
    }

    @Test
    fun refusesResponsesAndQuestionCountsOtherThanOne() {
        val response = packet(dnsFlags = 0x8180)
        assertNull(DnsPacketCodec.parseUdpDnsQuery(response, response.size, dnsAddress))
        val noQuestion = packet(questionCount = 0)
        assertNull(DnsPacketCodec.parseUdpDnsQuery(noQuestion, noQuestion.size, dnsAddress))
        val twoQuestions = packet(questionCount = 2)
        assertNull(DnsPacketCodec.parseUdpDnsQuery(twoQuestions, twoQuestions.size, dnsAddress))
    }

    @Test
    fun refusesANameWithoutQuestionTypeAndClass() {
        val truncated = packet(
            question = byteArrayOf(
                3, 'w'.code.toByte(), 'w'.code.toByte(), 'w'.code.toByte(), 0,
            ),
        )
        assertNull(DnsPacketCodec.parseUdpDnsQuery(truncated, truncated.size, dnsAddress))
    }

    @Test
    fun refusesALengthPastThePacket() {
        assertNull(DnsPacketCodec.parseUdpDnsQuery(packet(), packet().size + 1, dnsAddress))
    }
}
